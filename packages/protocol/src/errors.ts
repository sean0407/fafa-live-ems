/** 現場電腦回報錯誤時可以送的種類：只有瀏覽器內建的。別的一律記成 Error（自訂的名稱裡可能夾帶資料）。 */
export const ERROR_NAMES: ReadonlySet<string> = new Set([
  'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'EvalError', 'URIError', 'AggregateError', 'InternalError',
  'AbortError', 'ConstraintError', 'DataCloneError', 'DataError', 'EncodingError', 'InvalidAccessError', 'InvalidStateError', 'NetworkError', 'NotAllowedError',
  'NotFoundError', 'NotReadableError', 'NotSupportedError', 'OperationError', 'OverconstrainedError', 'QuotaExceededError', 'ReadOnlyError',
  'SecurityError', 'TimeoutError', 'TransactionInactiveError', 'UnknownError', 'VersionError',
]);
