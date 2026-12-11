// SilicTS trusted isolated request snapshot. Project license not selected.
/**
 * Internal v2: copies bounded plain data without changing scalar types or fields.
 * Request limits return Error; unsupported prototypes, accessors, live carriers,
 * cycles and global runtime limits trap before destination allocation.
 */
export declare function snapshot<T>(value: T): T | Error;
