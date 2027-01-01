import { Body, Controller, Delete, Get, Param, Patch, Post } from "@nestjs/common";
import type {
  AgentProfileCreateRequest,
  AgentProfileRecord,
  AgentProfileUpdateRequest,
} from "@agent-in-box/protocol";
import { AgentProfileService } from "./agent-profile.service";

@Controller("/api/v1/agent-profiles")
export class AgentProfileController {
  constructor(private readonly profiles: AgentProfileService) {}

  @Get()
  list(): Promise<AgentProfileRecord[]> {
    return this.profiles.list();
  }

  @Post()
  create(@Body() input: AgentProfileCreateRequest): Promise<AgentProfileRecord> {
    return this.profiles.create(input);
  }

  @Get(":id")
  detail(@Param("id") id: string): Promise<AgentProfileRecord> {
    return this.profiles.get(id);
  }

  @Patch(":id")
  update(
    @Param("id") id: string,
    @Body() input: AgentProfileUpdateRequest,
  ): Promise<AgentProfileRecord> {
    return this.profiles.update(id, input);
  }

  @Delete(":id")
  async remove(@Param("id") id: string): Promise<{ deleted: true }> {
    await this.profiles.delete(id);
    return { deleted: true };
  }
}
