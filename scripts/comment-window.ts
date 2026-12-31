// Whose comments count, and reading enough of them (#602).
//
// The pipeline keeps its state in comment markers, and reads an issue's or PR's latest COMMENT_PAGE
// comments. The repo is public, so other people's comments can take up that window (#602). This reads
// older pages until the window holds as many comments that count as it would without them. Pure apart
// from `older`, which asks GitHub for the page before a cursor. Used by scripts/board-sync.ts and
// scripts/pr-steward.ts.

const MAINTAINER_ROLES = ['OWNER', 'MEMBER', 'COLLABORATOR'];
/**
 * Whether a comment's author maintains this repo, by the role GitHub gives them (`authorAssociation`), not
 * by login: a login can change, and somebody else can then take the old one. Agents and workflows post
 * with the owner's token, so their comments have the owner's role.
 */
export const isMaintainerRole = (association: string | undefined): boolean =>
  association !== undefined && MAINTAINER_ROLES.includes(association);

/** Comments per page: the most GitHub's GraphQL API returns at once. */
export const COMMENT_PAGE = 100;
/** At most this many older pages per issue or PR, so a very long thread can't use up the API quota. */
export const MAX_OLDER_PAGES = 10;

/** What a GraphQL `comments(last: …)` answer holds, oldest first. `pageInfo` is asked for with PAGE_INFO. */
export interface CommentPage<T> {
  readonly nodes: readonly T[];
  readonly pageInfo?: { readonly hasPreviousPage: boolean; readonly startCursor: string | null };
}
export const PAGE_INFO = 'pageInfo { hasPreviousPage startCursor }';

/**
 * The comments of `page`, with older ones in front until COMMENT_PAGE of them count or there are no more.
 * Null when MAX_OLDER_PAGES didn't get there: the state is unknown, so the caller leaves the item alone.
 */
export async function fillCommentWindow<T>(
  page: CommentPage<T>,
  counts: (comment: T) => boolean,
  older: (before: string) => Promise<CommentPage<T>>,
): Promise<T[] | null> {
  let all = [...page.nodes];
  let info = page.pageInfo;
  for (let read = 0; info?.hasPreviousPage && info.startCursor !== null; read++) {
    if (all.filter(counts).length >= COMMENT_PAGE) break;
    if (read >= MAX_OLDER_PAGES) return null;
    const next = await older(info.startCursor);
    all = [...next.nodes, ...all];
    info = next.pageInfo;
  }
  return all;
}
