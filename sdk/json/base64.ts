// SilicTS binary JSON field. Project license not selected.
declare const base64Field: unique symbol;
/** Decode a canonical Base64 JSON string directly into a mutable Buffer. */
export interface Base64 extends Buffer { readonly [base64Field]: true }
