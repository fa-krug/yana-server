"use client";

import { ArrowDown, ArrowUp, TriangleAlertIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Suspense, use, useOptimistic, useState, useTransition, type ReactNode } from "react";
import { toast } from "sonner";

import { BulkActionBar, type BulkAction } from "@/components/crud/bulk-action-bar";
import { DataTableBody, DataTableHeader, type Column } from "@/components/crud/data-table";
import { TableRowsSkeleton } from "@/components/data-skeleton";
import { TagBadge } from "@/components/tags/tag-badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Table } from "@/components/ui/table";
import { deleteTimelines, reorderTimelines } from "@/lib/timelines/actions";
import type { TimelineListRow } from "@/lib/timelines/queries";
import { attempt } from "@/lib/timelines/result";
import { cn } from "@/lib/utils";

import { NeedsTags } from "./needs-tags";

type Offset = -1 | 1;

const rowId = (row: TimelineListRow) => String(row.id);

/** None is sortable: the order is the user's own. */
function useTimelinesColumns(
  rows: TimelineListRow[],
  onMove: (index: number, offset: Offset) => void,
): Column<TimelineListRow>[] {
  const t = useTranslations("timelines");

  return [
    {
      key: "name",
      header: t("columns.name"),
      cell: (row) => (
        <div className="space-y-1.5 whitespace-normal">
          <Link
            href={`/timelines/${row.id}`}
            className="block font-medium wrap-anywhere hover:underline"
          >
            {row.name}
          </Link>
          {row.tags.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {row.tags.map((tag) => (
                <TagBadge
                  key={tag.id}
                  name={tag.name}
                  color={tag.color}
                  className="block h-5 max-w-full truncate px-1.5 py-0 text-xs leading-5 font-normal"
                />
              ))}
            </div>
          ) : (
            <p className="flex items-start gap-1.5 text-muted-foreground">
              <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              {t("noTags")}
            </p>
          )}
        </div>
      ),
    },
    {
      key: "order",
      header: t("columns.order"),
      className: "w-26 text-right",
      cell: (row) => {
        const index = rows.indexOf(row);
        return (
          <div className="flex justify-end gap-1">
            <MoveButton
              label={t("moveUp", { name: row.name })}
              atEnd={index === 0}
              onClick={() => onMove(index, -1)}
            >
              <ArrowUp />
            </MoveButton>
            <MoveButton
              label={t("moveDown", { name: row.name })}
              atEnd={index === rows.length - 1}
              onClick={() => onMove(index, 1)}
            >
              <ArrowDown />
            </MoveButton>
          </div>
        );
      },
    },
  ];
}

/**
 * `aria-disabled` rather than `disabled` at either end of the list: disabling
 * the button that was just pressed would drop the keyboard focus, leaving
 * nowhere to press "move down" from.
 */
function MoveButton({
  label,
  atEnd,
  onClick,
  children,
}: {
  label: string;
  atEnd: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      aria-label={label}
      aria-disabled={atEnd}
      onClick={atEnd ? undefined : onClick}
      // Finger-sized on a phone, where this page is mostly used.
      className="size-10 aria-disabled:opacity-40 sm:size-8"
    >
      {children}
    </Button>
  );
}

/**
 * `rows === undefined` is the "not loaded yet" state: everything renders for
 * real except the rows, whose number is unknown.
 */
export function TimelinesTable({
  rows,
  hasTags = false,
}: {
  rows?: TimelineListRow[];
  /** Whether the user has any tag at all. Only decides what an empty list says. */
  hasTags?: boolean;
}) {
  const t = useTranslations("timelines");
  const router = useRouter();
  const [selection, setSelection] = useState<string[]>([]);
  const [announcement, setAnnouncement] = useState("");
  const [, start] = useTransition();
  // Moves show at once and can be made faster than they are saved. Each one
  // sends the complete order as displayed, so the last one decides.
  const [ordered, showOrder] = useOptimistic(
    rows ?? [],
    (_current: TimelineListRow[], next: TimelineListRow[]) => next,
  );
  const columns = useTimelinesColumns(ordered, move);

  const pageIds = ordered.map(rowId);
  // A timeline deleted in another window leaves the list on the next refresh,
  // and must not stay selected.
  const selected = selection.filter((id) => pageIds.includes(id));
  const count = selected.length;

  function move(index: number, offset: Offset): void {
    const next = [...ordered];
    const [row] = next.splice(index, 1);
    next.splice(index + offset, 0, row);

    setAnnouncement(
      t("moved", { name: row.name, position: index + offset + 1, total: next.length }),
    );
    start(async () => {
      showOrder(next);
      const result = await attempt(() => reorderTimelines(next.map((timeline) => timeline.id)));
      if (result.ok) return;
      setAnnouncement("");
      toast.error(t(result.errorKey ?? "saveFailed"));
      router.refresh();
    });
  }

  async function removeSelected(): Promise<boolean> {
    const result = await attempt(() => deleteTimelines(selected.map(Number)));
    if (!result.ok) {
      toast.error(t(result.errorKey ?? "deleteFailed"));
      return false;
    }

    setSelection([]);
    router.refresh();

    if (result.deleted === 0) toast.info(t("deletedNone"));
    else toast.success(t("deleted", { count: result.deleted }));
    return true;
  }

  const actions: BulkAction[] = [
    {
      key: "delete",
      label: t("deleteConfirm"),
      destructive: true,
      confirm: {
        title: t("bulkDeleteTitle", { count }),
        description: t("bulkDeleteDescription", { count }),
        confirmLabel: t("deleteConfirm"),
      },
      run: removeSelected,
    },
  ];

  return (
    <div className="space-y-4">
      <BulkActionBar count={count} actions={actions} onClear={() => setSelection([])} />
      {/* Fixed, so that a long name or tag is wrapped or cut off rather than
          pushing the move buttons off a phone's screen. */}
      <Table className="table-fixed">
        <DataTableHeader
          columns={columns}
          pageIds={pageIds}
          selected={selected}
          onSelectedChange={setSelection}
        />
        {rows ? (
          <DataTableBody
            rows={ordered}
            columns={columns}
            rowId={rowId}
            selected={selected}
            onSelectedChange={setSelection}
            empty={<EmptyState hasTags={hasTags} />}
          />
        ) : (
          <TableRowsSkeleton columns={columns.length} />
        )}
      </Table>
      <p role="status" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}

type Promises = { timelinesPromise: Promise<TimelineListRow[]>; hasTagsPromise: Promise<boolean> };

function TimelinesResolved({ timelinesPromise, hasTagsPromise }: Promises) {
  return <TimelinesTable rows={use(timelinesPromise)} hasTags={use(hasTagsPromise)} />;
}

/** What `/timelines` renders. */
export function TimelinesSection(props: Promises) {
  return (
    <Suspense fallback={<TimelinesTable />}>
      <TimelinesResolved {...props} />
    </Suspense>
  );
}

function EmptyState({ hasTags }: { hasTags: boolean }) {
  const t = useTranslations("timelines.empty");

  return (
    <div className="mx-auto max-w-md space-y-3 whitespace-normal">
      <p className="font-medium text-foreground">{t("title")}</p>
      <p>{t("description")}</p>
      {hasTags ? (
        <Link
          href="/timelines/new"
          className={cn(buttonVariants({ variant: "outline" }), "text-foreground")}
        >
          {t("create")}
        </Link>
      ) : (
        <NeedsTags />
      )}
    </div>
  );
}
