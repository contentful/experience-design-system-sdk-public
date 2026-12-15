import { importProfileDirectory } from './import-profile.js';
import {
  captureFailureDiagnostic as capture,
  type FailureContext,
  type FailureDiagnostic,
} from '../steps/exploration/src/services/validation-child/failure-diagnostics.js';
export {
  errorCode,
  validFailureDiagnostic,
  type FailureCause,
  type FailureContext,
  type FailureDiagnostic,
} from '../steps/exploration/src/services/validation-child/failure-diagnostics.js';

export function captureFailureDiagnostic(
  error: unknown,
  context: FailureContext,
  directory = importProfileDirectory(),
): FailureDiagnostic {
  return capture(error, context, directory);
}
