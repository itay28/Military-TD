import { describe, expect, it, vi } from 'vitest';
import { COMMENT_PAGE, fillCommentWindow, MAX_OLDER_PAGES, type CommentPage } from '../scripts/comment-window';

// GitHub returns an issue's latest 100 comments. On a public repo other people's comments can push the
// pipeline's markers out of that window, so older pages are read until it holds 100 that count (#602).
interface Comment {
  readonly mine: boolean;
  readonly n: number;
}
const counts = (c: Comment) => c.mine;
const comments = (n: number, mine: boolean, from = 0): Comment[] =>
  Array.from({ length: n }, (_, i) => ({ mine, n: from + i }));
const page = (nodes: Comment[], startCursor: string | null = null): CommentPage<Comment> => ({
  nodes,
  pageInfo: { hasPreviousPage: startCursor !== null, startCursor },
});

describe('fillCommentWindow (#602)', () => {
  it('asks for nothing more when every comment was read', async () => {
    const older = vi.fn(async () => page([]));
    expect(await fillCommentWindow(page(comments(3, false)), counts, older)).toHaveLength(3);
    expect(older).not.toHaveBeenCalled();
  });

  it('asks for nothing more when the page is full of comments that count', async () => {
    const older = vi.fn(async () => page([]));
    await fillCommentWindow(page(comments(COMMENT_PAGE, true), 'c1'), counts, older);
    expect(older).not.toHaveBeenCalled();
  });

  it('reads older pages, oldest first, until enough count', async () => {
    const older = vi.fn(async (before: string) =>
      before === 'c2' ? page(comments(100, false, 100), 'c1') : page(comments(100, true, 0), 'c0'),
    );
    const all = await fillCommentWindow(page(comments(100, false, 200), 'c2'), counts, older);
    expect(older.mock.calls).toEqual([['c2'], ['c1']]);
    expect(all?.map((c) => c.n)).toEqual(Array.from({ length: 300 }, (_, i) => i));
  });

  it('stops at the first comment', async () => {
    const all = await fillCommentWindow(page(comments(100, false, 1), 'c1'), counts, async () =>
      page(comments(1, true)),
    );
    expect(all).toHaveLength(101);
  });

  it('gives up with null after MAX_OLDER_PAGES, so the caller leaves the issue alone', async () => {
    const older = vi.fn(async () => page(comments(100, false), 'more'));
    expect(await fillCommentWindow(page(comments(100, false), 'c1'), counts, older)).toBeNull();
    expect(older).toHaveBeenCalledTimes(MAX_OLDER_PAGES);
  });
});
