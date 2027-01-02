"use client";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { TagDetailRow } from "@/lib/tags/queries";

import { TagBadge } from "./tag-badge";
import { TagColorDot } from "./tag-color-dot";

/** Picks any number of tags. `value` holds the ids as strings, as Base UI's `<Select>` wants. */
export function TagSelect({
  id,
  tags,
  value,
  onValueChange,
  placeholder,
  disabled,
  className,
}: {
  /** What the caller's `<Label htmlFor>` points at. */
  id: string;
  tags: TagDetailRow[];
  value: string[];
  onValueChange: (ids: string[]) => void;
  placeholder: string;
  disabled?: boolean;
  /** Applied to the trigger. */
  className?: string;
}) {
  return (
    <Select
      multiple
      value={value}
      onValueChange={(ids: string[]) => onValueChange(ids)}
      items={tags.map((tag) => ({ value: String(tag.id), label: tag.name }))}
      disabled={disabled}
    >
      <SelectTrigger id={id} className={className}>
        <SelectValue placeholder={placeholder}>
          {value.length === 0 ? (
            <span className="text-muted-foreground">{placeholder}</span>
          ) : (
            <div className="flex min-w-0 flex-wrap gap-1">
              {value.map((tagId) => {
                const tag = tags.find((candidate) => String(candidate.id) === tagId);
                return tag ? (
                  <TagBadge
                    key={tagId}
                    name={tag.name}
                    color={tag.color}
                    className="block h-4 max-w-full truncate px-1.5 py-0 text-[10px] leading-4"
                  />
                ) : null;
              })}
            </div>
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {tags.map((tag) => (
          <SelectItem key={tag.id} value={String(tag.id)}>
            <span className="flex items-center gap-2">
              <TagColorDot color={tag.color} />
              {tag.name}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
