// A fixture for mcp-tag-shapes-fails.ts: line 9 restates a tag shape in a tool
// description, which the lint must name. The comment on the next line must not trip it.
// A value tagged as { "$type": "Date" } is an example in tagExamples.
import { tagExamples } from '@whystate/protocol';

export const description = [
  'Finds the first entry where the value at the path meets the condition.',
  tagExamples().date,
  'NaN is sent as { "$type": "Number", "value": "NaN" }.',
].join('\n');
