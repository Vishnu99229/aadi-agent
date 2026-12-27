# Searching Google Drive for a name with an apostrophe

Status: open, for a later investigation. Found on 27 December 2026 by reading the code. Not reproduced
and not fixed. PR #115 neither causes nor touches it: the live release `46670de` has the same code.

## The problem

When the text to search for has a straight apostrophe in it, such as `O'Brien proposal`, the search
that Aadi sends to Drive is malformed. Drive should refuse it, so the file isn't found even when it is
there.

| Search | What Aadi would get back |
|---|---|
| `search_drive` | "Tool failed: …", with Google's answer |
| `search_everywhere` | "Sources that failed: Drive (failed)". The other sources are still searched |

Both say that the search failed, and not that there is no such file.

## The cause

`searchDriveFiles` in `src/google/drive.ts` escapes the text in the wrong order:

```ts
const safe = query.replace(/'/g, "\\'").replace(/\\/g, "\\\\");
```

1. The first step is right. `O'Brien` becomes `O\'Brien`, which is how Google wants it. [1]
2. The second step doubles every backslash, the one just added too: `O\\'Brien`.
3. Drive reads `\\` as a backslash that belongs to the name. The apostrophe after it then ends the name
   too early, and what follows is no valid search.

A name with a backslash and no apostrophe is escaped correctly. A curly apostrophe (`’`) is left as it
is.

## For the investigation

- **Reproduce it**, with his approval: one search for a file with an apostrophe in its name. It only
  reads.
- **See whether it has happened** in real use, from the records of failed Drive searches.
- **The likely fix** is the other order: the backslash first, then the apostrophe. Google's example with
  both is `name contains 'quinn\'s paper\\essay'`. [1]
- **`search_everywhere` stops at the refusal.** It tries the words one by one only when the whole text
  finds nothing.
- **The model comparison won't show it.** Its stand-in for Drive (`scripts/compare/replay.ts`) ignores
  punctuation, so it finds the file.

This is the only place where Aadi puts a text into a Drive search. The search for recent files has only
a date in it.

## Source

1. https://developers.google.com/workspace/drive/api/guides/search-files
