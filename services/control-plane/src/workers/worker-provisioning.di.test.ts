import "reflect-metadata";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import type { TaskCreateRequest, TaskCreateResult, TaskRecord } from "@agent-in-box/protocol";
import type { TaskWorkerProvisioning } from "./worker-provisioning.service";

type NodeRequire = ReturnType<typeof createRequire>;
type MockInstance = Record<string, unknown>;

interface InstanceWrapperLike {
  instance: unknown;
  setInstanceByContextId(
    contextId: unknown,
    value: { instance: unknown; isResolved: boolean; isPending: boolean },
  ): void;
}

interface NestModuleLike {
  providers: Map<unknown, InstanceWrapperLike>;
  controllers: Map<unknown, InstanceWrapperLike>;
  injectables: Map<unknown, InstanceWrapperLike>;
  exports: Set<unknown>;
}

interface NestContainerLike {
  getModules(): Map<unknown, NestModuleLike>;
}

interface NestInjectorLike {
  loadProvider(wrapper: InstanceWrapperLike, moduleRef: NestModuleLike): Promise<void>;
  loadController(wrapper: InstanceWrapperLike, moduleRef: NestModuleLike): Promise<void>;
}

interface NestInjectorHarness {
  workerProvisioningInstance: unknown;
  taskControllerInstance: unknown;
  workerProvisioningModule: NestModuleLike;
}

function resolvePackageRoot(): string {
  const cwdCandidate = process.cwd();
  if (fs.existsSync(path.join(cwdCandidate, "src/workers/worker-provisioning.service.ts"))) {
    return cwdCandidate;
  }
  const repoCandidate = path.resolve(process.cwd(), "services/control-plane");
  if (fs.existsSync(path.join(repoCandidate, "src/workers/worker-provisioning.service.ts"))) {
    return repoCandidate;
  }
  throw new Error(`无法定位 control-plane 包目录（cwd=${process.cwd()}）`);
}

function removeDirBestEffort(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM") throw error;
      // Windows can briefly retain handles after require / tsc program emit.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

function compileControlPlaneTo(packageRoot: string, outDir: string): void {
  const tsconfigPath = path.join(packageRoot, "tsconfig.json");
  const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    packageRoot,
    {
      outDir,
      declaration: false,
      declarationMap: false,
      sourceMap: false,
      noEmitOnError: true,
    },
    tsconfigPath,
  );
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const emitResult = program.emit();
  const diagnostics = [...ts.getPreEmitDiagnostics(program), ...emitResult.diagnostics];
  if (diagnostics.length > 0) {
    throw new Error(
      ts.formatDiagnostics(diagnostics, {
        getCanonicalFileName: (fileName) => fileName,
        getCurrentDirectory: () => packageRoot,
        getNewLine: () => "\n",
      }),
    );
  }
}

async function buildNestInjectorFromCompiledApp(
  nodeRequire: NodeRequire,
  distDir: string,
  extraProviderMocks: ReadonlyMap<unknown, MockInstance>,
): Promise<NestInjectorHarness> {
  const { AppModule } = nodeRequire(path.join(distDir, "app.module.js")) as {
    AppModule: new () => unknown;
  };
  const { WorkerTaskProvisioningService } = nodeRequire(
    path.join(distDir, "workers/worker-provisioning.service.js"),
  ) as { WorkerTaskProvisioningService: abstract new (...args: never[]) => unknown };
  const { TaskController } = nodeRequire(path.join(distDir, "tasks/task.controller.js")) as {
    TaskController: abstract new (...args: never[]) => unknown;
  };

  const { ApplicationConfig } = nodeRequire("@nestjs/core/application-config") as {
    ApplicationConfig: new () => unknown;
  };
  const { NestContainer } = nodeRequire("@nestjs/core/injector/container") as {
    NestContainer: new (config: unknown, options?: unknown) => NestContainerLike;
  };
  const { Injector } = nodeRequire("@nestjs/core/injector/injector") as {
    Injector: new (options?: unknown) => NestInjectorLike;
  };
  const { InstanceWrapper } = nodeRequire("@nestjs/core/injector/instance-wrapper") as {
    InstanceWrapper: new (metadata: unknown) => InstanceWrapperLike;
  };
  const { STATIC_CONTEXT } = nodeRequire("@nestjs/core/injector/constants") as {
    STATIC_CONTEXT: unknown;
  };
  const { GraphInspector } = nodeRequire("@nestjs/core/inspector/graph-inspector") as {
    GraphInspector: new (container: unknown) => unknown;
  };
  const { MetadataScanner } = nodeRequire("@nestjs/core/metadata-scanner") as {
    MetadataScanner: new () => unknown;
  };
  const { DependenciesScanner } = nodeRequire("@nestjs/core/scanner") as {
    DependenciesScanner: new (
      container: unknown,
      metadataScanner: unknown,
      graphInspector: unknown,
      applicationConfig: unknown,
    ) => { scan(module: unknown): Promise<void> };
  };

  const applicationConfig = new ApplicationConfig();
  const container = new NestContainer(applicationConfig, { abortOnError: false });
  const graphInspector = new GraphInspector(container);
  const metadataScanner = new MetadataScanner();
  const scanner = new DependenciesScanner(
    container,
    metadataScanner,
    graphInspector,
    applicationConfig,
  );
  // Scan the real compiled AppModule import graph.
  await scanner.scan(AppModule);

  const mockWrapperFor = (token: unknown, mockInstance: MockInstance): InstanceWrapperLike => {
    const wrapper = new InstanceWrapper({
      token,
      name: typeof token === "function" ? (token as { name: string }).name : String(token),
      metatype: Object,
    });
    wrapper.setInstanceByContextId(STATIC_CONTEXT, {
      instance: mockInstance,
      isResolved: true,
      isPending: false,
    });
    return wrapper;
  };

  // Replace every provider except WorkerTaskProvisioningService with pre-resolved
  // mocks so NO real service constructors, DB connections, listeners or timers run.
  // Controllers other than TaskController are likewise mocked.
  for (const moduleRef of container.getModules().values()) {
    for (const [token] of [...moduleRef.providers.entries()]) {
      if (token === WorkerTaskProvisioningService) continue;
      const label = `mock:${typeof token === "function" ? token.name : String(token)}`;
      moduleRef.providers.set(
        token,
        mockWrapperFor(token, extraProviderMocks.get(token) ?? { __mock: label }),
      );
    }
    for (const [token] of [...moduleRef.controllers.entries()]) {
      if (token === TaskController) continue;
      moduleRef.controllers.set(token, mockWrapperFor(token, { __mock: "controller" }));
    }
    for (const [token] of [...moduleRef.injectables.entries()]) {
      moduleRef.injectables.set(token, mockWrapperFor(token, { __mock: "injectable" }));
    }
  }

  let workerProvisioningWrapper: InstanceWrapperLike | undefined;
  let taskControllerWrapper: InstanceWrapperLike | undefined;
  let workerProvisioningModule: NestModuleLike | undefined;
  let taskControllerModule: NestModuleLike | undefined;
  for (const moduleRef of container.getModules().values()) {
    if (moduleRef.providers.has(WorkerTaskProvisioningService)) {
      workerProvisioningWrapper = moduleRef.providers.get(WorkerTaskProvisioningService);
      workerProvisioningModule = moduleRef;
    }
    if (moduleRef.controllers.has(TaskController)) {
      taskControllerWrapper = moduleRef.controllers.get(TaskController);
      taskControllerModule = moduleRef;
    }
  }
  if (
    !workerProvisioningWrapper ||
    !taskControllerWrapper ||
    !workerProvisioningModule ||
    !taskControllerModule
  ) {
    throw new Error("AppModule 扫描后未找到 WorkerTaskProvisioningService 或 TaskController");
  }

  const injector = new Injector({ preview: false, snapshot: false });
  await injector.loadProvider(workerProvisioningWrapper, workerProvisioningModule);
  await injector.loadController(taskControllerWrapper, taskControllerModule);

  return {
    workerProvisioningInstance: workerProvisioningWrapper.instance,
    taskControllerInstance: taskControllerWrapper.instance,
    workerProvisioningModule,
  };
}

describe("WorkerTaskProvisioningService AppModule DI startup (compiled JS, isolated temp config, mocked services)", () => {
  const cleanupDirs: string[] = [];
  afterAll(() => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) removeDirBestEffort(dir);
    }
  });

  it("compiles AppModule with tsc, resolves WorkerTaskProvisioningService and injects it into TaskController via real Nest Injector", async () => {
    const packageRoot = resolvePackageRoot();
    const buildTmp = fs.mkdtempSync(path.join(packageRoot, ".di-test-build-"));
    cleanupDirs.push(buildTmp);
    const fakeDataTmp = fs.mkdtempSync(path.join(os.tmpdir(), "aib-di-data-"));
    cleanupDirs.push(fakeDataTmp);

    // 1. Compile production TypeScript with the package's real tsconfig.
    const distDir = path.join(buildTmp, "dist");
    compileControlPlaneTo(packageRoot, distDir);

    // 2. Point all data/config env vars at an isolated temp directory with fake config.
    const envKeys = [
      "AGENT_IN_BOX_DATA_ROOT",
      "HOME",
      "USERPROFILE",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "CONTROL_PLANE_HOST",
      "CONTROL_PLANE_PORT",
      "AGENT_IN_BOX_SUPERVISOR_URL",
    ];
    const previousEnv = new Map<string, string | undefined>();
    for (const key of envKeys) previousEnv.set(key, process.env[key]);
    process.env.AGENT_IN_BOX_DATA_ROOT = path.join(fakeDataTmp, "data");
    process.env.HOME = fakeDataTmp;
    process.env.USERPROFILE = fakeDataTmp;
    process.env.XDG_CONFIG_HOME = path.join(fakeDataTmp, "config");
    process.env.XDG_CACHE_HOME = path.join(fakeDataTmp, "cache");
    process.env.CONTROL_PLANE_HOST = "127.0.0.1";
    process.env.CONTROL_PLANE_PORT = "0";
    process.env.AGENT_IN_BOX_SUPERVISOR_URL = "http://127.0.0.1:9/mock-supervisor";

    try {
      const nodeRequire = createRequire(path.join(buildTmp, "package.json"));
      const { WorkerTaskProvisioningService } = nodeRequire(
        path.join(distDir, "workers/worker-provisioning.service.js"),
      ) as { WorkerTaskProvisioningService: abstract new (...args: never[]) => unknown };
      const { TaskController } = nodeRequire(path.join(distDir, "tasks/task.controller.js")) as {
        TaskController: abstract new (...args: never[]) => unknown;
      };
      const { WorkerRuntimeService } = nodeRequire(
        path.join(distDir, "workers/worker-runtime.service.js"),
      ) as { WorkerRuntimeService: abstract new (...args: never[]) => unknown };
      const { ResourceManagerService } = nodeRequire(
        path.join(distDir, "resources/resource-manager.service.js"),
      ) as { ResourceManagerService: abstract new (...args: never[]) => unknown };
      const { AgentProfileService } = nodeRequire(
        path.join(distDir, "agents/agent-profile.service.js"),
      ) as { AgentProfileService: abstract new (...args: never[]) => unknown };
      const { TaskService } = nodeRequire(
        path.join(distDir, "persistence/services/task-service.js"),
      ) as { TaskService: abstract new (...args: never[]) => unknown };

      // Guard against `import type` regressions emitting Function/Object in tsc metadata.
      const paramTypes = Reflect.getMetadata(
        "design:paramtypes",
        WorkerTaskProvisioningService,
      ) as unknown[];
      expect(paramTypes[1]).toBe(WorkerRuntimeService);
      expect(paramTypes[4]).toBe(ResourceManagerService);
      expect(paramTypes[5]).toBe(AgentProfileService);

      // Mock external TaskService before Nest injection so no DB is touched.
      const task = { id: "task-di-startup", status: "queued" } as TaskRecord;
      const createMock = vi.fn(async () => ({ task, created: true }) as TaskCreateResult);
      const extraMocks = new Map<unknown, MockInstance>([[TaskService, { create: createMock }]]);

      const harness = await buildNestInjectorFromCompiledApp(nodeRequire, distDir, extraMocks);
      const provisioningInstance = harness.workerProvisioningInstance as {
        onModuleDestroy(): void;
        startInBackground(taskId: string, initial?: { status: string }): TaskWorkerProvisioning;
      };
      const controller = harness.taskControllerInstance as {
        provisioning: unknown;
        create(
          input: TaskCreateRequest,
          key?: string,
        ): Promise<TaskCreateResult & { workerProvisioning?: TaskWorkerProvisioning }>;
      };

      expect(provisioningInstance).toBeInstanceOf(WorkerTaskProvisioningService);
      expect(controller).toBeInstanceOf(TaskController);
      expect(controller.provisioning).toBe(provisioningInstance);
      expect(harness.workerProvisioningModule.exports.has(WorkerTaskProvisioningService)).toBe(
        true,
      );

      // Exercise the DI-wired controller end-to-end with mocked external collaborators.
      const snapshot: TaskWorkerProvisioning = {
        taskId: task.id,
        state: "preparing",
        stage: "正在准备 Worker",
        message: "正在准备合适的 Worker",
        workerId: null,
        action: null,
        error: null,
        retryable: false,
        reason: null,
        updatedAt: new Date().toISOString(),
      };
      const startSpy = vi
        .spyOn(provisioningInstance, "startInBackground")
        .mockReturnValue(snapshot);

      try {
        const result = await controller.create(
          { projectId: "project-di", vmId: "vm-di", objective: "验证 AppModule DI" },
          "di-idempotency-key",
        );
        expect(createMock).toHaveBeenCalledTimes(1);
        expect(startSpy).toHaveBeenCalledWith(task.id, { status: "queued" });
        expect(result.task.id).toBe(task.id);
        expect(result.workerProvisioning).toEqual(snapshot);
      } finally {
        provisioningInstance.onModuleDestroy();
      }
    } finally {
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 180_000);
});
