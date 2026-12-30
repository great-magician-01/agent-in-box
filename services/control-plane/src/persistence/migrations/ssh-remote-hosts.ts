// SSH execution targets, encrypted SSH profiles, TOFU host-key trust and transfer audit.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

async function createVmInstancesTable(
  db: Kysely<DatabaseSchema>,
  name: string,
  options: { nullableImage: boolean; includeTargetKind: boolean },
): Promise<void> {
  await db.schema
    .createTable(name)
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("name", "text", (column) => column.notNull())
    .addColumn("image_id", "text", (column) => (options.nullableImage ? column : column.notNull()))
    .addColumn("os_family", "text", (column) => column.notNull())
    .addColumn("cpu_count", "integer", (column) => column.notNull())
    .addColumn("memory_bytes", "integer", (column) => column.notNull())
    .addColumn("disk_bytes", "integer", (column) => column.notNull())
    .addColumn("storage_root", "text", (column) => column.notNull())
    .addColumn("power_state", "text", (column) => column.notNull())
    .addColumn("guest_health", "text", (column) => column.notNull())
    .addColumn("created_at", "text", (column) => column.notNull())
    .addColumn("last_started_at", "text")
    .addColumn("provisioning_state", "text", (column) => column.notNull().defaultTo("none"))
    .addColumn("provisioning_message", "text")
    .addColumn("provisioning_started_at", "text")
    .addColumn("target_kind", "text", (column) => column.notNull().defaultTo("vm"))
    .addForeignKeyConstraint(
      "vm_instances_image_fk",
      ["image_id"],
      "images",
      ["id"],
      (constraint) => constraint.onDelete("restrict"),
    )
    .execute();
  if (!options.includeTargetKind) {
    await sql`alter table vm_instances_new drop column target_kind`.execute(db);
  }
}

async function rebuildVmInstances(
  db: Kysely<DatabaseSchema>,
  options: { nullableImage: boolean; includeTargetKind: boolean },
): Promise<void> {
  // Requires runner foreignKeysOff mode (see MigrationDefinition). Child FK
  // definitions continue to name "vm_instances", verified by foreign_key_check.
  await createVmInstancesTable(db, "vm_instances_new", options);
  if (options.includeTargetKind) {
    await sql`
      insert into vm_instances_new (
        id, name, image_id, os_family, cpu_count, memory_bytes, disk_bytes, storage_root,
        power_state, guest_health, created_at, last_started_at, provisioning_state,
        provisioning_message, provisioning_started_at
      )
      select
        id, name, image_id, os_family, cpu_count, memory_bytes, disk_bytes, storage_root,
        power_state, guest_health, created_at, last_started_at, provisioning_state,
        provisioning_message, provisioning_started_at
      from vm_instances
    `.execute(db);
  } else {
    await sql`
      insert into vm_instances_new (
        id, name, image_id, os_family, cpu_count, memory_bytes, disk_bytes, storage_root,
        power_state, guest_health, created_at, last_started_at, provisioning_state,
        provisioning_message, provisioning_started_at
      )
      select
        id, name, image_id, os_family, cpu_count, memory_bytes, disk_bytes, storage_root,
        power_state, guest_health, created_at, last_started_at, provisioning_state,
        provisioning_message, provisioning_started_at
      from vm_instances
      where image_id is not null
    `.execute(db);
  }
  await db.schema.dropTable("vm_instances").execute();
  await sql`alter table vm_instances_new rename to vm_instances`.execute(db);
}

export const migrations026: Record<string, MigrationDefinition> = {
  "026_ssh_remote_hosts": {
    foreignKeysOff: true,
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("ssh_profiles")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("name", "text", (column) => column.notNull())
        .addColumn("host", "text", (column) => column.notNull())
        .addColumn("port", "integer", (column) => column.notNull())
        .addColumn("username", "text", (column) => column.notNull())
        .addColumn("auth_type", "text", (column) => column.notNull())
        .addColumn("password_ciphertext", "text")
        .addColumn("private_key_ciphertext", "text")
        .addColumn("passphrase_ciphertext", "text")
        .addColumn("default_workspace_path", "text")
        .addColumn("command_approval", "text", (column) =>
          column.notNull().defaultTo("non_readonly"),
        )
        .addColumn("read_only", "integer", (column) => column.notNull().defaultTo(0))
        .addColumn("connect_timeout_ms", "integer", (column) => column.notNull().defaultTo(15000))
        .addColumn("exec_timeout_ms", "integer", (column) => column.notNull().defaultTo(120000))
        .addColumn("last_test_at", "text")
        .addColumn("last_test_status", "text")
        .addColumn("last_test_message", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .execute();
      await sql`create unique index if not exists ssh_profiles_name_unique on ssh_profiles(name)`.execute(
        db,
      );

      await rebuildVmInstances(db, { nullableImage: true, includeTargetKind: true });

      await db.schema
        .createTable("ssh_target_configs")
        .addColumn("vm_id", "text", (column) => column.primaryKey())
        .addColumn("profile_id", "text")
        .addColumn("host", "text", (column) => column.notNull())
        .addColumn("port", "integer", (column) => column.notNull())
        .addColumn("username", "text", (column) => column.notNull())
        .addColumn("default_workspace_path", "text")
        .addColumn("remote_runtime_root", "text")
        .addColumn("additional_allowed_roots_json", "text", (column) =>
          column.notNull().defaultTo("[]"),
        )
        .addColumn("max_tool_calls", "integer", (column) => column.notNull().defaultTo(800))
        .addColumn("max_duration_ms", "integer", (column) => column.notNull().defaultTo(1800000))
        .addColumn("max_transfer_bytes", "integer", (column) =>
          column.notNull().defaultTo(256 * 1024 * 1024),
        )
        .addColumn("remote_worker_port", "integer")
        .addColumn("local_worker_port", "integer")
        .addColumn("remote_model_port", "integer")
        .addColumn("remote_workspace_port", "integer")
        .addColumn("installed_bundle_sha256", "text")
        .addColumn("desired_state", "text", (column) => column.notNull().defaultTo("disconnected"))
        .addColumn("last_connected_at", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "ssh_target_configs_vm_fk",
          ["vm_id"],
          "vm_instances",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "ssh_target_configs_profile_fk",
          ["profile_id"],
          "ssh_profiles",
          ["id"],
          (constraint) => constraint.onDelete("set null"),
        )
        .execute();
      await sql`
        create unique index if not exists ssh_target_configs_profile_unique
        on ssh_target_configs(profile_id)
        where profile_id is not null
      `.execute(db);

      await db.schema
        .createTable("ssh_known_hosts")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("host", "text", (column) => column.notNull())
        .addColumn("port", "integer", (column) => column.notNull())
        .addColumn("key_type", "text", (column) => column.notNull())
        .addColumn("fingerprint", "text", (column) => column.notNull())
        .addColumn("source", "text", (column) => column.notNull().defaultTo("tofu"))
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .execute();
      await sql`
        create unique index if not exists ssh_known_hosts_host_port_unique
        on ssh_known_hosts(host, port)
      `.execute(db);

      await db.schema
        .createTable("ssh_file_transfers")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("task_id", "text", (column) => column.notNull())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("direction", "text", (column) => column.notNull())
        .addColumn("remote_path", "text", (column) => column.notNull())
        .addColumn("host_path", "text")
        .addColumn("inbox_file_id", "text")
        .addColumn("file_name", "text", (column) => column.notNull())
        .addColumn("size_bytes", "integer", (column) => column.notNull())
        .addColumn("sha256", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("error_message", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "ssh_file_transfers_task_fk",
          ["task_id"],
          "tasks",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "ssh_file_transfers_worker_fk",
          ["worker_id"],
          "workers",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "ssh_file_transfers_inbox_fk",
          ["inbox_file_id"],
          "inbox_files",
          ["id"],
          (constraint) => constraint.onDelete("set null"),
        )
        .execute();
      await sql`
        create index if not exists ssh_file_transfers_task_idx
        on ssh_file_transfers(task_id, created_at)
      `.execute(db);

      await db.schema
        .alterTable("cua_tokens")
        .addColumn("audience", "text", (column) => column.notNull().defaultTo("cua"))
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.dropTable("ssh_file_transfers").ifExists().execute();
      await db.schema.dropTable("ssh_target_configs").ifExists().execute();
      await sql`drop index if exists ssh_known_hosts_host_port_unique`.execute(db);
      await db.schema.dropTable("ssh_known_hosts").ifExists().execute();
      await sql`drop index if exists ssh_profiles_name_unique`.execute(db);
      await db.schema.dropTable("ssh_profiles").ifExists().execute();
      await db.schema.alterTable("cua_tokens").dropColumn("audience").execute();

      // Destructive rollback restores pre-026 NOT NULL image_id and omits target_kind
      // (rows with image_id NULL are not carried over). Child tables without ON DELETE
      // cascade must not reference SSH targets when rolling back.
      await rebuildVmInstances(db, { nullableImage: false, includeTargetKind: false });
    },
  },
};
