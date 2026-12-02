# session/permission

## GET /api/session/{sessionID}/permission

Retrieve pending permission requests owned by a session.

Returns: `{ data: Permission.Request[] }`

## GET /api/session/{sessionID}/permission/{requestID}

Retrieve a pending permission request owned by a session.

Returns: `{ data: Permission.Request }`

## Types

- `Permission.Reason`: `{ resource: string; spelling?: string; rule?: Permission.Rule }`
- `Permission.Request`: `{ id: string; sessionID: string; action: string; resources: string[]; alternates?: string[][]; save?: string[]; metadata?: Record<string, unknown>; source?: Permission.Source; message?: string; reasons?: Permission.Reason[] }`
- `Permission.Rule`: `{ action: string; resource: string; effect: "allow" | "deny" | "ask"; message?: string }`
- `Permission.Source`: `{ type: "tool"; messageID: string; id: string }`
