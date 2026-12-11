# Face port: what is not carried, and why

| Item | Where it exists in v0.1.2 | Decision | Reason |
|---|---|---|---|
| `sheet.tsx` + `sheet.css` | `frontend/src/face/sheet.*` | not carried | dev-only review harness |
| Phone-strip rules | `shell.css:110-112` | not carried | the target has no phone strip |
| `face-pass.test.ts` | `frontend/src/test/` | not carried | the source dashboard does not exist in the target |
| Button and busy hooks | `components/{Button,useBusy}.ts` | replaced in C | no shared busy primitive |
| Window icon | BrowserWindow | done in slice A | the bundle icon is used |
