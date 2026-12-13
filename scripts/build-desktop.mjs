import { build } from 'esbuild';
import { writeFile } from 'node:fs/promises';

const options = { bundle:true, target:'chrome120', loader:{'.css':'text'}, legalComments:'none' };
await build({ ...options, entryPoints:['plugin/ui.jsx'], format:'cjs', external:['react'], outfile:'dist/client.js',
  banner:{ js:'window.__ModuleLoader__.load({ id: "agentflow-orchestrator", factory: (require) => { const module = { exports: {} };' },
  footer:{ js:'return module.exports; } });' } });
const preview = await build({...options, entryPoints:['plugin/preview.jsx'], minify:true, write:false});
await writeFile('dist/AgentFlow-preview.html', `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentFlow · 交互预览</title>
<div id="app"></div><script>${preview.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script></html>`);
