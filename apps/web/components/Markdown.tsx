import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Renders task-prompt markdown with GitHub-flavored extensions. No rehype-raw:
 * raw HTML in the source is not rendered, keeping the XSS surface closed.
 */
export default function Markdown({ children }: { children: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{children}</ReactMarkdown>
    </div>
  );
}
