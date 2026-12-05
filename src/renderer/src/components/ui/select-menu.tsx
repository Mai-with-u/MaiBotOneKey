import { Check, ChevronDown } from "lucide-react";
import { Select } from "radix-ui";
import { cn } from "@/lib/utils";

interface SelectMenuProps<T extends string> {
  "aria-label": string;
  className?: string;
  disabled?: boolean;
  options: readonly { value: T; label: string }[];
  value: T;
  onValueChange: (value: T) => void;
}

export function SelectMenu<T extends string>({
  "aria-label": label,
  className,
  disabled,
  options,
  value,
  onValueChange,
}: SelectMenuProps<T>) {
  return (
    <Select.Root
      disabled={disabled}
      onValueChange={(next) => {
        const option = options.find((item) => item.value === next);
        if (option) onValueChange(option.value);
      }}
      value={value}
    >
      <Select.Trigger
        aria-label={label}
        className={cn(
          "inline-flex h-9 items-center justify-between gap-2 rounded-md border border-input bg-background px-2 text-sm text-foreground",
          "outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-60",
          className,
        )}
        data-slot="select-trigger"
      >
        <Select.Value />
        <Select.Icon asChild>
          <ChevronDown className="size-3.5 shrink-0" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          className="z-[110] flex max-h-[var(--radix-select-content-available-height)] min-w-[var(--radix-select-trigger-width)] flex-col overflow-hidden rounded-md border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg"
          data-slot="select-menu"
          position="popper"
          sideOffset={4}
        >
          <Select.Viewport className="min-h-0">
            {options.map((option) => (
              <Select.Item
                className="flex cursor-pointer items-center justify-between gap-3 rounded-sm px-2 py-1.5 outline-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground"
                data-slot="select-item"
                key={option.value}
                value={option.value}
              >
                <Select.ItemText>{option.label}</Select.ItemText>
                <Select.ItemIndicator>
                  <Check className="size-3.5" />
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}
