import type { ModelCapabilities, ModelEvent, ModelProviderError, ModelRequest, ModelResponse, ModelUsage, Protocol } from '../domain/model-gateway.js';
export interface ProviderRequest extends ModelRequest {provider_id:string; requested_model:string; operation_id:string; beforeSend?:()=>void; observe?:(phase:'ACKNOWLEDGED'|'RUNNING'|'USAGE',providerRequestId:string|null)=>void}
export interface ProviderReconciliation {
  queryOperationStatus(providerRequestId:string):Promise<'SUCCEEDED'|'FAILED'|'RUNNING'|'UNKNOWN'>;
  queryUsage(providerRequestId:string):Promise<ModelUsage|null>;
  cancelOperation(providerRequestId:string):Promise<'CONFIRMED_CANCELLED'|'REQUESTED'|'STILL_RUNNING'|'UNKNOWN'>;
}
export interface ModelProvider {
  readonly id:string; readonly protocol:Protocol; readonly supportsSecurityBeforeSend?:boolean; credentialResolverBinding?():(reference:string)=>string|undefined; securityContext?():{origin:string;fingerprint:string};
  readonly reconciliation?:ProviderReconciliation;
  getCapabilities():ModelCapabilities;
  invoke(request:ProviderRequest, signal?:AbortSignal):Promise<ModelResponse>;
  stream(request:ProviderRequest, signal?:AbortSignal):AsyncIterable<ModelEvent>;
  normalizeUsage(raw:unknown):ModelUsage;
  normalizeError(error:unknown):ModelProviderError;
}
