// Saved prompts, findings and file excerpts are shown to a later session under
// Crosshead's own headings. A file can contain a line that looks exactly like
// one of those headings, or like the start of the user's request, and so pass
// its text off as something it is not. Mark such lines as quoted.
const HEADING = /^([^\S\n]*)(?=(?:Crosshead (?:runtime context|attached|freshness|hooks)\b|Current [^\n:]{1,60} request:|Explicitly saved memory\b|Hot memory findings\b|Prior task request:|Prior findings, observed earlier\b|Observed source excerpts\b|(?:Latest a|A)gent finding\b|Earlier agent findings\b|Source "[^\n]*:|\[Crosshead:|Capabilities:|<\/?system-reminder\b))/gim;

export const quoteHeadings = (text: string): string => text.replace(HEADING, "$1> ");
