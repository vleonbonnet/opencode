import type { DatabaseMigration } from "../migration.js"

// Runs before automation_run existed left only their prompts. Import each prompt an automation sent, so that a review
// of the automations sees the runs that prompted a model since automations began. Runs that prompted nothing left no
// trace and stay unknown.
const migration: DatabaseMigration.Migration = {
  id: "20261212003000_automation_run_backfill",
  statements: [
    `
        INSERT INTO \`automation_run\` (
          \`id\`, \`automation_id\`, \`run\`, \`name\`, \`action_type\`, \`trigger\`, \`due_at\`, \`time_started\`,
          \`time_ended\`, \`manual\`, \`outcome\`, \`output\`, \`session_id\`, \`message_id\`, \`state_changed\`
        )
        SELECT
          'aur_' || substr(m.\`id\`, 5),
          json_extract(m.\`data\`, '$.metadata.automation.id'),
          json_extract(m.\`data\`, '$.metadata.automation.run'),
          coalesce(a.\`name\`, json_extract(m.\`data\`, '$.metadata.automation.name'), ''),
          coalesce(
            json_extract(a.\`action\`, '$.type'),
            CASE WHEN substr(m.\`id\`, -5) = '_send' THEN 'code' ELSE 'prompt' END
          ),
          a.\`trigger\`,
          json_extract(m.\`data\`, '$.metadata.automation.dueAt'),
          m.\`time_created\`,
          m.\`time_created\`,
          0,
          CASE WHEN json_extract(m.\`data\`, '$.metadata.automation.late') THEN 'late' ELSE 'fired' END,
          NULL,
          m.\`session_id\`,
          m.\`id\`,
          NULL
        FROM \`session_message\` m
        LEFT JOIN \`automation\` a ON a.\`id\` = json_extract(m.\`data\`, '$.metadata.automation.id')
        WHERE m.\`id\` > 'msg_aut_' AND m.\`id\` < 'msg_aut\`'
          AND m.\`type\` = 'user'
          AND json_extract(m.\`data\`, '$.metadata.automation.id') IS NOT NULL
          AND substr(m.\`id\`, 1, length(json_extract(m.\`data\`, '$.metadata.automation.id')) + 5)
            = 'msg_' || json_extract(m.\`data\`, '$.metadata.automation.id') || '_'
          AND NOT EXISTS (SELECT 1 FROM \`automation_run\` r WHERE r.\`message_id\` = m.\`id\`);
      `,
  ],
}

export default migration
