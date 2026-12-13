// A fixture for mcp-tag-shapes-fails.ts: line 9 restates a tag shape in a tool
// description, which the lint must name. The comment on the next line must not trip it.
// A value tagged as { "$type": "Date" } is described in TAGGED_VALUES_GUIDE.
import { TAGGED_VALUES_GUIDE } from '@whystate/protocol';

export const description = [
  'Finds the first entry where the value at the path meets the condition.',
  TAGGED_VALUES_GUIDE,
  'NaN is sent as { "$type": "Number", "value": "NaN" }.',
].join('\n');
