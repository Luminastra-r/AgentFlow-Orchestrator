import { dryRunDatabase,CordisConfigurationResolver,UnattendedRuntimeAuthority,SqliteSecurityPermitAuthority,ManagedProcessDiscovery,WindowsProcessDiscoveryAdapter,LinuxProcessDiscoveryAdapter,RuntimeHealthMonitor,proxyHealthProbe,ConsumerRegistry,EventEngine,SqliteEventStore,runtime,RuntimeDriftMonitor } from './index.js';
import type { ResolveRuntimeInput,ManagedProcessRoot } from './index.js';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { openDatabase,migrate } from './infrastructure/persistence/sqlite/database.js';
import { RuntimeSecurity } from './application/security/runtime-security.js';
import { RuntimeInventoryScanner,type ConfigRoot } from './infrastructure/security/inventory.js';
import { PreviewEgressIsolation } from './infrastructure/security/egress-policy.js';
import type { Assessment,Inventory } from './domain/security/models.js';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { RuntimeConfigurationCompleteness,type CompleteRuntimeInput } from './application/runtime-discovery/configuration-completeness.js';
import { SafePackageResolver } from './application/runtime-discovery/package-resolver.js';
import { composeRuntimeHost } from './application/runtime-host.js';
import { ModelRegistry } from './application/model-registry.js';
import { HttpModelProvider,type HttpProviderConfig } from './infrastructure/adapters/model-provider.js';
import type { ModelProfile,RoleRoute } from './domain/model-gateway.js';
import { UnattendedRuntimeContract } from './application/security/unattended.js';

const dryRun=process.argv.includes('--dry-run');
const [command,path,project,...args]=process.argv.slice(2).filter(v=>v!=='--dry-run');
const mutating=new Set(['configure','scan-save','assess','heartbeat','exception','health-check','drift-reconcile','unattended-launch','unattended-require']);
const commands=['package-inspect','plugin-inspect','plugin-permissions','host-verify','host-report','host-preflight','config-resolve','config-explain','process-tree','health-check','health-status','unattended-preflight','unattended-require','unattended-launch','permit-inspect','drift-reconcile','configure','scan','scan-save','inventory','providers','plugins','processes','destinations','assess','assessments','findings','drift','gate','heartbeat','exception','egress-preview','egress-validate','report'];
try{
  if(!command||!path||!project||!commands.includes(command))throw Error('Usage: npm run runtime-security -- <command> <database> <project-id> [arguments]; see docs/SECURITY_GATE.md');
  z.uuid().parse(project);
  // Read commands open SQLite read-only and never auto-migrate or create directories.
  const original=mutating.has(command)&&!dryRun?openDatabase(resolve(path)):new DatabaseSync(resolve(path),{readOnly:true});
  const db=dryRun?dryRunDatabase(original):original;
  try{
    if(mutating.has(command))migrate(db);
    const service=new RuntimeSecurity(db),os=new PreviewEgressIsolation();
    const json=(i:number)=>JSON.parse(readFileSync(resolve(z.string().min(1).parse(args[i])),'utf8')) as unknown;
    let result:unknown;
    if(command==='package-inspect'){
      const input=z.strictObject({authorized_roots:z.array(z.string()),specifier:z.string().min(1),anchors:z.array(z.string()).min(1),mode:z.enum(['import','require']),conditions:z.array(z.string()).optional(),lockfile:z.string().optional()}).parse(json(0));
      result=new SafePackageResolver(input.authorized_roots).resolve({specifier:input.specifier,anchors:input.anchors,mode:input.mode,...(input.conditions?{conditions:input.conditions}:{}),...(input.lockfile?{lockfile:input.lockfile}:{})});
    }else if(command==='plugin-inspect'){
      const input=z.strictObject({authorized_roots:z.array(z.string()),configuration:z.unknown()}).parse(json(0));
      const resolution=new RuntimeConfigurationCompleteness(input.authorized_roots).resolve(input.configuration as CompleteRuntimeInput);
      result={scope:'STATIC_OBSERVATION',plugins:resolution.plugins,package_resolutions:resolution.package_resolutions,unknown_semantics:resolution.unknown_semantics};
    }else if(command==='host-report'){
      result={scope:'PERSISTED_REPORT_ONLY',live_host_verified:false,assembly:service.history('host-assembly',project).at(-1)??null,completeness:service.history('runtime-completeness',project).at(-1)??null};
    }else if(command==='host-verify'||command==='host-preflight'||command==='plugin-permissions'){
      // Rebuild actual objects in an isolated database. JSON supplies only data, never component objects or verification statuses.
      const input=z.strictObject({authorized_roots:z.array(z.string()).min(1),runtime_profile_id:z.string().min(1),profiles:z.array(z.unknown()),routes:z.array(z.unknown()),providers:z.array(z.unknown()),configuration:z.unknown().optional(),resources:z.array(z.strictObject({component_name:z.string(),schema_path:z.string(),declaration_path:z.string()})).optional()}).parse(json(0));
      const isolated=dryRunDatabase(db),contents=new Map<string,Uint8Array>(),hash=(content:Uint8Array)=>createHash('sha256').update(content).digest('hex'),secret=()=>undefined;
      const host=composeRuntimeHost({db:isolated,projectId:project,runtimeProfileId:input.runtime_profile_id,evidenceRoot:'unused-memory-evidence',authorizedRoots:input.authorized_roots,modelRegistry:new ModelRegistry(input.profiles as ModelProfile[],input.routes as RoleRoute[]),providers:input.providers.map(p=>new HttpModelProvider(p as HttpProviderConfig,secret)),credentialResolver:{resolve:secret},evidenceFiles:{put(id,content){contents.set(id,content.slice());return {storageUri:`memory:${id}`,contentHash:hash(content),fileSize:content.byteLength};},read(id){const content=contents.get(id);if(!content)throw Error('Missing memory evidence');return content.slice();},hash}});
      try{
        const prepared=input.configuration===undefined?undefined:host.prepareNative(input.configuration as CompleteRuntimeInput,input.resources??[]);
        result={scope:'CONTROLLED_HOST_PREVIEW',assembly:host.assembly(),...(prepared?{configuration:prepared.resolution,validations:prepared.validations,completeness:prepared.proof}:{}),readiness:'UNKNOWN',would_start:false,reasons:['HEALTH_AND_LIVE_HOST_REQUIRED'],persistent_effects:false,model_calls:0};
      }finally{await host.shutdown();isolated.close();}
    }else if(command==='config-resolve'||command==='config-explain'||command==='drift-reconcile'){
      const input=z.strictObject({authorized_roots:z.array(z.string()),runtime_profile_id:z.string(),configuration:z.unknown()}).parse(json(0));
      const resolver=new CordisConfigurationResolver(input.authorized_roots);
      if(command==='drift-reconcile')result=await new RuntimeDriftMonitor(service,project,input.runtime_profile_id,resolver,input.configuration as ResolveRuntimeInput).reconcile();
      else {const resolved=new RuntimeConfigurationCompleteness(input.authorized_roots).resolve(input.configuration as CompleteRuntimeInput);result=command==='config-explain'?{configuration_sources:resolved.configuration_sources,merge_trace:resolved.merge_trace,unknown_semantics:resolved.unknown_semantics,configuration_status:resolved.configuration_status,package_status:resolved.package_status}:resolved;}
    }else if(command==='unattended-preflight'){
      const contract=UnattendedRuntimeContract.parse(json(0));if(contract.project_id!==project)throw Error('Project mismatch');
      result=dryRun?{project_id:project,readiness:'UNKNOWN',would_start:false,reasons:['LIVE_HOST_REASSEMBLY_REQUIRED']}:new UnattendedRuntimeAuthority(service).preflight(contract);
    }
    else if(command==='unattended-require')result=new UnattendedRuntimeAuthority(service).require(project);
    else if(command==='unattended-launch'){
      const input=z.strictObject({contract:z.unknown(),version_id:z.uuid(),previous_version_id:z.uuid().nullable(),key:z.string()}).parse(json(0)),contract=UnattendedRuntimeContract.parse(input.contract);if(contract.project_id!==project)throw Error('Project mismatch');
      if(dryRun)result={project_id:project,readiness:'UNKNOWN',worker_would_start:false,reasons:['LIVE_HOST_REASSEMBLY_REQUIRED']};else throw Error('LIVE_HOST_REASSEMBLY_REQUIRED: use the application composition root launcher');
    }else if(command==='permit-inspect')result=new SqliteSecurityPermitAuthority(db).inspect(z.uuid().parse(args[0]));
    else if(command==='health-status'){const latest=service.history<{observations:{expires_at:string;observed_status:string}[]}>('health',project).at(-1);result=latest?{...latest,observations:latest.observations.map(o=>({...o,observed_status:o.expires_at<=service.now()?'EXPIRED':o.observed_status}))}:null;}
    else if(command==='health-check'){
      const input=z.strictObject({proxy_url:z.string().url()}).parse(json(0)),registry=new ConsumerRegistry(),engine=new EventEngine(new SqliteEventStore(db),registry,runtime);
      const monitor=new RuntimeHealthMonitor(service,engine,[proxyHealthProbe(input.proxy_url),{component_id:'adapter',check_type:'ADAPTER',probe:async()=> 'UNKNOWN'},{component_id:'session',check_type:'SESSION',probe:async()=> 'UNKNOWN'}]);registry.register(monitor.consumer());
      if(dryRun)result=monitor.plan();else {monitor.schedule(project);engine.register();while(engine.tick('health-cli')>0){}await monitor.runPending();result=monitor.status(project);}
    }else if(command==='process-tree'){
      const input=z.strictObject({roots:z.array(z.unknown()),executables:z.array(z.string())}).parse(json(0));if(dryRun)result={scope:'EXPLICIT_PID_AND_DESCENDANTS',would_query:input.roots};else {const discovery=new ManagedProcessDiscovery(process.platform==='win32'?new WindowsProcessDiscoveryAdapter():new LinuxProcessDiscoveryAdapter(),input.executables);for(const root of input.roots)discovery.register(root as ManagedProcessRoot);result=await discovery.discover();}
    }else if(command==='configure'){
      const input=z.strictObject({runtime_profile_id:z.string(),mode:z.string(),policy:z.unknown()}).parse(json(0));
      result=service.configure(project,input.runtime_profile_id,input.mode,input.policy);
    }else if(command==='scan'||command==='scan-save'){
      const input=z.strictObject({runtime_profile_id:z.string(),roots:z.array(z.strictObject({path:z.string(),layer:z.enum(['bundle','profile','home','overlay','system','project','plugin','unknown']),order:z.number().int().optional()}))}).parse(json(0));
      // Every root comes from the explicit invocation file; no HOME or disk discovery.
      const snapshot=new RuntimeInventoryScanner(input.roots.map(r=>r.path)).scan(project,input.runtime_profile_id,input.roots as ConfigRoot[]);
      result=command==='scan-save'?service.inventory(snapshot):snapshot;
    }else if(command==='assess')result=service.assess(project);
    else if(command==='heartbeat')result=service.heartbeat(project,z.strictObject({proxy:z.boolean(),adapter:z.boolean(),session:z.boolean()}).parse(json(0)));
    else if(command==='exception')result=service.grantException(project,json(0));
    else if(command==='gate') {result=service.check(project,args[0]??'CLI_CHECK',args[1]);if(!(result as {allowed:boolean}).allowed)process.exitCode=2;}
    else if(command==='egress-preview'){const binding=service.binding(project);if(!binding)throw Error('Security binding required');result=os.previewEgressChanges(os.generateEgressPolicy(binding.policy,z.enum(['WINDOWS_FIREWALL','LINUX_NFTABLES']).parse(args[0])));}
    else if(command==='egress-validate')result=os.validateEgressPolicy(json(0));
    else if(command==='assessments')result=service.history<Assessment>('assessment',project);
    else if(command==='findings')result=service.history<Assessment>('assessment',project).at(-1)?.findings??[];
    else if(command==='drift')result=service.history('invalidation',project);
    else if(command==='report')result={scope:'SCOPED_APPLICATION_ONLY',os_enforcement:'NOT_VERIFIED',binding:service.binding(project),inventory:service.history('inventory',project),assessments:service.history('assessment',project),exceptions:service.history('exception',project),drift:service.history('invalidation',project),blocked:service.history('gate',project)};
    else {const inventory=service.history<Inventory>('inventory',project).at(-1);result=command==='providers'?inventory?.components.filter(c=>c.component_type==='MODEL_PROVIDER'):command==='processes'?inventory?.components.filter(c=>c.component_type==='EXTERNAL_SUBPROCESS'||c.component_type==='ACP_AGENT'):command==='plugins'?inventory?.components.filter(c=>!['MODEL_PROVIDER','EXTERNAL_SUBPROCESS'].includes(c.component_type)):command==='destinations'?inventory?.destinations:inventory;}
    console.log(JSON.stringify(dryRun?{dry_run:true,persistent_effects:false,result:result??null}:result??null,null,2));
  }finally{db.close();if(db!==original)original.close();}
}catch{console.error('RUNTIME_SECURITY_COMMAND_FAILED: check arguments, authorization, configuration and database schema; sensitive input withheld');process.exitCode=1;}
