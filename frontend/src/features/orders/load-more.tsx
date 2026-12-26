import { Button } from '../../components/ui/button';
import { Spinner } from '../../components/ui/spinner';

interface LoadMoreProps {
  query: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    fetchNextPage: () => Promise<unknown>;
  };
}

/** "Load more" for the F15 lists (25 orders per page). */
export function LoadMore({ query }: LoadMoreProps) {
  if (!query.hasNextPage) return null;
  return (
    <div className="flex flex-col items-center gap-2">
      {query.isFetchNextPageError ? (
        <p role="alert" className="text-sm text-danger">
          More orders could not be loaded. Please try again.
        </p>
      ) : null}
      <Button
        variant="secondary"
        className="min-h-12"
        // aria-disabled (not disabled) while loading: a disabled button drops keyboard focus.
        aria-disabled={query.isFetchingNextPage}
        onClick={() => {
          if (!query.isFetchingNextPage) void query.fetchNextPage();
        }}
      >
        {query.isFetchingNextPage ? <Spinner label="Loading more" /> : null}
        Load more
      </Button>
    </div>
  );
}
