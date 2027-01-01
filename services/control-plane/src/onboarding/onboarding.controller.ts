import { Body, Controller, Get, HttpCode, HttpStatus, Patch, Post } from "@nestjs/common";
import type {
  OnboardingCompleteResult,
  OnboardingState,
  SettingsView,
} from "@agent-in-box/protocol";
import { OnboardingService } from "./onboarding.service";

@Controller("api/v1")
export class OnboardingController {
  constructor(private readonly onboarding: OnboardingService) {}

  @Get("onboarding")
  state(): Promise<OnboardingState> {
    return this.onboarding.state();
  }

  @Post("onboarding/complete")
  @HttpCode(HttpStatus.OK)
  complete(@Body() body: unknown): Promise<OnboardingCompleteResult> {
    return this.onboarding.complete(body);
  }

  @Get("settings")
  async settings(): Promise<SettingsView> {
    return this.view(await this.onboarding.state());
  }

  @Patch("settings")
  async updateSettings(@Body() body: unknown): Promise<SettingsView> {
    return this.view(await this.onboarding.updateSettings(body));
  }

  private async view(onboarding: OnboardingState): Promise<SettingsView> {
    const retention = await this.onboarding.retentionSettingsState();
    return {
      resourcePolicy: onboarding.resourcePolicy,
      security: onboarding.security,
      workerLifecycle: await this.onboarding.workerLifecyclePolicy(),
      routerAutonomy: await this.onboarding.routerAutonomyPolicy(),
      retention: retention.settings,
      ...(retention.corrupted ? { retentionCorrupted: true } : {}),
      dataRoot: onboarding.dataRoot,
      dataRootSource: onboarding.dataRootSource,
      onboarding,
    };
  }
}
