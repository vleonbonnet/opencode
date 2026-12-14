export * as PermissionReply from "./permission-reply.js"

import { Schema } from "effect"

export const Cause = Schema.Literals(["user", "batch", "saved", "plugin", "closed", "deleted", "moved"]).annotate({
  identifier: "Permission.ReplyCause",
  description:
    'What gave a permission request its reply. Only user is the user answering this request, through a client. The request may instead follow another request\'s reply: batch, another request of the same assistant message was rejected, which rejects them all; saved, an "always" reply to another request saved an approval that covers this one. plugin: a plugin replied. The last three are no answer at all, the request rejected because it can no longer be asked: closed, its Location closed first, as when OpenCode restarts or reloads; deleted, its Session was deleted; moved, its Session moved to another Location.',
})
export type Cause = typeof Cause.Type
