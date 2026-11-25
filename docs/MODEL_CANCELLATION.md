# Model cancellation

ModelGateway.cancel(operationId,remote=false) aborts the live request controller and appends LOCAL_CANCEL. With an explicitly implemented Provider capability and known request ID, it separately records CANCEL_REQUESTED and the remote response: CONFIRMED_CANCELLED, REQUESTED, STILL_RUNNING or UNKNOWN. Without that capability it reports UNSUPPORTED_OR_UNKNOWN.

No cancellation response settles Usage or releases an unknown reservation. Even confirmed remote cancellation needs a final trustworthy cost record. A successful local abort only means connection cancellation was requested; the provider may already be generating or charging.

Proxy disconnects propagate AbortSignal; active stream abandonment remains UNKNOWN. Observation rows and existing Operation records retain the evidence. No actual Provider remote cancellation endpoint was invoked or assumed supported in this stage.
