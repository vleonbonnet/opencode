import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261212002011_automation_run",
  statements: [
    `
        CREATE TABLE \`automation_run\` (
          \`id\` text PRIMARY KEY,
          \`automation_id\` text NOT NULL,
          \`run\` integer,
          \`name\` text NOT NULL,
          \`action_type\` text NOT NULL,
          \`trigger\` text,
          \`due_at\` integer,
          \`time_started\` integer NOT NULL,
          \`time_ended\` integer,
          \`manual\` integer DEFAULT false NOT NULL,
          \`outcome\` text NOT NULL,
          \`output\` text,
          \`session_id\` text,
          \`message_id\` text,
          \`state_changed\` integer
        );
      `,
    `CREATE INDEX \`automation_run_time_idx\` ON \`automation_run\` (\`time_started\`);`,
    `CREATE INDEX \`automation_run_automation_idx\` ON \`automation_run\` (\`automation_id\`,\`time_started\`);`,
  ],
}

export default migration
