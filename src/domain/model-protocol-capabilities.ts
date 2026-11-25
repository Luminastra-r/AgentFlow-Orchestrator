/** Declared proxy protocol surface; endpoint/model permission is still enforced separately. */
export const modelProtocolCapabilities={
  chat:{system:'SUPPORTED',developer:'SUPPORTED',text:'SUPPORTED',function_tools:'SUPPORTED',tool_results:'SUPPORTED',streaming:'SUPPORTED',reasoning_replay:'SUPPORTED',reasoning_controls:'UNSUPPORTED',max_tokens:'SUPPORTED',max_completion_tokens:'SUPPORTED',temperature:'SUPPORTED',top_p:'SUPPORTED',stop:'SUPPORTED',json_object:'SUPPORTED',json_schema:'UNSUPPORTED',image_url:'SUPPORTED',image_base64:'SUPPORTED',audio:'UNSUPPORTED',video:'UNSUPPORTED'},
  messages:{request:'UNSUPPORTED',reason:'Route A uses source-verified openai-completions configuration; no lossy conversion'},
} as const;
