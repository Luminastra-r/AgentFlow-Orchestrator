# Parameter and modality matrix

Executable declarations: `src/domain/model-protocol-capabilities.ts`. Strict proxy schemas reject unknown fields. These are protocol capabilities, not promises that every configured upstream model supports them.

| Surface | Status | Handling |
| --- | --- | --- |
| system / developer / user / assistant text | SUPPORTED | Roles and content preserved |
| function definitions / calls / results | SUPPORTED | Neutral tools and result IDs; SDK roundtrip tested; tool name must match history |
| SSE | SUPPORTED | Raw bytes forwarded with backpressure; final native Usage captured |
| reasoning_content replay | SUPPORTED | Neutral reasoning_context translates back; no fabricated hidden reasoning |
| reasoning_effort / vendor thinking controls | UNSUPPORTED | Reject, configure SDK compat accordingly |
| max_tokens / max_completion_tokens | SUPPORTED | Exactly one positive cap; normalized to max_output_tokens and checked against credential |
| temperature / top_p / stop | SUPPORTED | Preserve values; stop string becomes one-element sequence |
| tool_choice auto / none / required | SUPPORTED | Preserve policy; named forced tool object currently rejected |
| JSON object | SUPPORTED | Native JSON object response format |
| JSON schema / vendor extensions | UNSUPPORTED | Explicit validation error |
| store:false | SUPPORTED | Stateless operation; store:true rejected |
| images | PARTIAL | Model and Provider both must opt into images; user text/image arrays preserved |
| audio / video | UNSUPPORTED | Reject rather than stringify |

DSH `llm-pi-ai/src/context.ts:userContent` sends image data as base64 plus mimeType, so image handling is necessary. Accept PNG/JPEG/WEBP/GIF data URLs and HTTPS image URLs; never fetch image URLs in the gateway. Data MIME/signature consistency, per-image 4 MiB, aggregate 8 MiB and maximum eight images are checked. Proxy body limit is an independent limit and defaults to 1 MiB; image deployments must explicitly size it. URLs containing credentials or local/metadata host literals are rejected; downstream provider handling of URL DNS/content is not OS isolation. Explicit image detail high/low is currently rejected; default auto is supported.

`session_id` is a credential-bound optional field, not inferred from model or untrusted headers. Absent session identity stays null. Caller-controlled origin labels in Fake Runtime are scenario labels, not verified DSH lifecycle telemetry.

Non-streaming Chat responses preserve `reasoning_content` in `ModelResponse.response_reasoning_context` and return it through the proxy for subsequent turns. Chat reasoning history sent to the Responses adapter is explicitly rejected before HTTP dispatch (`UNSUPPORTED_RESPONSES_REASONING`); no unverified translation to Responses reasoning items is attempted.
