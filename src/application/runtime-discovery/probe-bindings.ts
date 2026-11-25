import type { HealthProbe } from './health-monitor.js';
const targets=new WeakMap<HealthProbe,object>();
/** Only trusted composition factories bind live probe targets; serialized manifests cannot register a target. */
export function bindProbeTarget(probe:HealthProbe,target:object):HealthProbe {targets.set(probe,target);return probe;}
export function getProbeTarget(probe:HealthProbe):object|undefined {return targets.get(probe);}
