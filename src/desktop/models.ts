// DSH's built-in provider uses deepseek-flash. A proxy may supply a custom
// model ID and expose its actual model in the DSH display name instead.
export function isFlash(model: {model:string; displayName:string}) {
  return [model.displayName,model.model].some(name=>
    /(?:^|[^a-z0-9])(?:deepseek[ _-]?flash|(?:deepseek|ds)?[ _-]?v?4[._-]1[ _-]?flash)(?![a-z0-9])/i.test(name)
  );
}
