import { ensure } from '../../domain/errors.js';

const issued=new WeakMap<()=>void,{invocationId:string;operationId:string}>();
/** Internal trusted-control-plane issuance; never expose this factory as a Worker tool. */
export function roleSendGuard(invocationId:string,operationId:string,check:()=>void):()=>void {
 const guard=()=>check();issued.set(guard,{invocationId,operationId});return guard;
}
export function requireRoleSendGuard(guard:(()=>void)|undefined,invocationId:string,operationId:string):void {
 const identity=guard&&issued.get(guard);
 ensure(identity?.invocationId===invocationId&&identity.operationId===operationId,'ROLE_SEND_GUARD_REQUIRED','Current invocation and operation bound send authority required');
}
