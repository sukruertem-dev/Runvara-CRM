import { sql, type SQL } from '@flexa/db';

/** A text[] parameter from arbitrary strings. Never built as an array literal (`{a,b}`): commas, quotes, braces and
 *  backslashes in a value would change it (`north,west` → two values). Passed as JSON and unpacked by the database. */
export const textArray = (values: readonly string[]): SQL => sql`ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))`;
