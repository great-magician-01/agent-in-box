import { Module, type Provider } from "@nestjs/common";
import { DatabaseService } from "./database.service";
import { APP_DATABASE, KYSELY } from "./tokens";
import { CatalogRepository } from "./repositories/catalog-repository";
import { TaskRepository } from "./repositories/task-repository";
import { WorkerArchiveRepository } from "./repositories/worker-archive-repository";
import { WorkerRepository } from "./repositories/worker-repository";
import { LeaseRepository } from "./repositories/lease-repository";
import { OutboxRepository } from "./repositories/outbox-repository";
import { EventDedupRepository } from "./repositories/event-dedup-repository";
import { TaskService, TASK_SERVICE_OPTIONS } from "./services/task-service";
import { LeaseService } from "./services/lease-service";
import { TaskRetentionService } from "./services/task-retention.service";
import { DataRetentionService } from "./services/data-retention.service";
import { ConversationRepository } from "./repositories/conversation-repository";

const kyselyProvider: Provider = {
  provide: KYSELY,
  useFactory: (database: DatabaseService) => database.db,
  inject: [DatabaseService],
};

const appDatabaseProvider: Provider = {
  provide: APP_DATABASE,
  useFactory: (database: DatabaseService) => database.appDatabase,
  inject: [DatabaseService],
};

@Module({
  providers: [
    DatabaseService,
    kyselyProvider,
    appDatabaseProvider,
    CatalogRepository,
    TaskRepository,
    WorkerRepository,
    WorkerArchiveRepository,
    LeaseRepository,
    OutboxRepository,
    EventDedupRepository,
    ConversationRepository,
    {
      provide: TASK_SERVICE_OPTIONS,
      useFactory: (database: DatabaseService) => ({ artifactRoot: database.layout.artifacts }),
      inject: [DatabaseService],
    },
    TaskService,
    LeaseService,
    TaskRetentionService,
    DataRetentionService,
  ],
  exports: [
    DatabaseService,
    KYSELY,
    APP_DATABASE,
    CatalogRepository,
    TaskRepository,
    WorkerRepository,
    WorkerArchiveRepository,
    LeaseRepository,
    OutboxRepository,
    EventDedupRepository,
    ConversationRepository,
    TaskService,
    LeaseService,
    DataRetentionService,
  ],
})
export class PersistenceModule {}
