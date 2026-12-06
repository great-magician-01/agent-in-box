import { lazy, memo, Suspense } from "react";

const MarkdownRenderer = lazy(() =>
  import("./MarkdownRenderer").then((module) => ({ default: module.MarkdownRenderer })),
);

/**
 * Messages render the same content for the life of the record, so memoizing on
 * the content string keeps parent re-renders (typing, polling) from reparsing
 * the whole conversation.
 */
export const MarkdownContent = memo(function MarkdownContent({ content }: { content: string }) {
  return (
    <Suspense fallback={<p className="markdown-fallback">{content}</p>}>
      <MarkdownRenderer content={content} />
    </Suspense>
  );
});
