// A line comment.
/** A doc comment. */
export const price = 1; // A trailing comment.

/* eslint-enable no-console */
// eslint-disable-next-line no-console -- a directive with a reason
console.log(price);

// @ts-expect-error -- a directive with a reason
export const total: string = price;
