import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";

import type { NvvpOption, SaleOption } from "./api";
import {
  deduplicateAssigneeGroups,
  formatSelectedAssigneeLabel,
  type AssigneeKey,
} from "./workerValidation";

const POPOVER_MAX_WIDTH = 560;
const POPOVER_MIN_WIDTH = 240;
const POPOVER_VIEWPORT_MARGIN = 16;

export function computeAssigneePopoverStyle(
  containerRect: Pick<DOMRect, "left" | "right">,
  viewportWidth: number,
  preferredAlign: "left" | "right"
): CSSProperties {
  const safeViewportWidth = Math.max(POPOVER_MIN_WIDTH + POPOVER_VIEWPORT_MARGIN * 2, viewportWidth);
  const width = Math.min(POPOVER_MAX_WIDTH, safeViewportWidth - POPOVER_VIEWPORT_MARGIN * 2);
  const maxViewportLeft = Math.max(POPOVER_VIEWPORT_MARGIN, safeViewportWidth - POPOVER_VIEWPORT_MARGIN - width);
  const preferredLeft = preferredAlign === "right" ? containerRect.right - width : containerRect.left;
  const clampedViewportLeft = Math.min(Math.max(preferredLeft, POPOVER_VIEWPORT_MARGIN), maxViewportLeft);
  const offsetLeft = Math.round(clampedViewportLeft - containerRect.left);

  return {
    left: `${offsetLeft}px`,
    right: "auto",
    width: `${Math.round(width)}px`,
  };
}

export function useAssigneePopoverPosition(
  open: boolean,
  containerRef: { current: HTMLDivElement | null },
  preferredAlign: "left" | "right"
): CSSProperties | undefined {
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | undefined>(undefined);
  const useSafeLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useSafeLayoutEffect(() => {
    if (!open || typeof window === "undefined") {
      setPopoverStyle(undefined);
      return;
    }

    const update = () => {
      const node = containerRef.current;
      if (!node) return;
      const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
      setPopoverStyle(computeAssigneePopoverStyle(node.getBoundingClientRect(), viewportWidth, preferredAlign));
    };

    update();
    window.addEventListener("resize", update);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && containerRef.current) {
      observer = new ResizeObserver(update);
      observer.observe(containerRef.current);
    }

    return () => {
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [open, containerRef, preferredAlign]);

  return popoverStyle;
}

type Props = {
  value: AssigneeKey;
  sales: SaleOption[];
  nvvps: NvvpOption[];
  allowUnassigned: boolean;
  showSaleColumn: boolean;
  unassignedDisabledHint?: string;
  nvvpEmptyText?: string;
  disabled?: boolean;
  loading?: boolean;
  error?: string | null;
  defaultOpen?: boolean;
  onRetry?: () => void;
  onChange: (nextKey: AssigneeKey) => void;
};

export function AssigneePicker({
  value,
  sales,
  nvvps,
  allowUnassigned,
  showSaleColumn,
  unassignedDisabledHint = "Mặc định gán cho tài khoản NVVP đang đăng nhập",
  nvvpEmptyText = "Chưa có tài khoản NVVP hợp lệ",
  disabled = false,
  loading = false,
  error = null,
  defaultOpen = false,
  onRetry,
  onChange,
}: Props) {
  const [open, setOpen] = useState(defaultOpen);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const popoverStyle = useAssigneePopoverPosition(open && !disabled, containerRef, "left");
  const deduped = deduplicateAssigneeGroups(showSaleColumn ? sales : [], nvvps);
  const selectedLabel = formatSelectedAssigneeLabel(value, deduped.sales, deduped.nvvps, { loading });

  useEffect(() => {
    if (!open) return;
    function handlePointerDown(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  function choose(nextKey: AssigneeKey) {
    onChange(nextKey);
    setOpen(false);
  }

  return (
    <div className="field assignee-picker" ref={containerRef}>
      <span className="field-label">Người phụ trách</span>
      <button
        type="button"
        className="assignee-trigger"
        role="combobox"
        aria-label="Người phụ trách"
        aria-expanded={open}
        aria-haspopup="listbox"
        data-assignee-value={value}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="assignee-trigger-text">
          {loading && !value ? "Đang tải danh sách người phụ trách..." : selectedLabel}
        </span>
        <span className="assignee-trigger-caret" aria-hidden="true">▾</span>
      </button>

      {loading && (
        <small className="assignee-status" role="status">
          Đang tải danh sách người phụ trách...
        </small>
      )}

      {error && (
        <div className="assignee-error" role="alert">
          <small className="field-error">{error}</small>
          {onRetry && (
            <button type="button" className="text-button assignee-retry-btn" onClick={onRetry}>
              Thử lại
            </button>
          )}
        </div>
      )}

      {open && !disabled && (
        <div
          className="assignee-popover"
          role="listbox"
          aria-label="Danh sách người phụ trách"
          style={popoverStyle}
        >
          <button
            type="button"
            role="option"
            aria-selected={value === ""}
            data-assignee-key=""
            disabled={!allowUnassigned}
            className={
              value === ""
                ? "assignee-option assignee-option-unassigned selected"
                : "assignee-option assignee-option-unassigned"
            }
            onClick={() => {
              if (!allowUnassigned) return;
              choose("");
            }}
          >
            <span>-- Chưa phân công --</span>
            {!allowUnassigned && (
              <small className="assignee-option-email">{unassignedDisabledHint}</small>
            )}
          </button>

          {loading && deduped.sales.length === 0 && deduped.nvvps.length === 0 ? (
            <div className="assignee-column-empty" role="status">
              Đang tải danh sách người phụ trách...
            </div>
          ) : (
            <div className="assignee-columns">
              <div className="assignee-column" role="group" aria-label="SALE">
                <div className="assignee-column-header">SALE</div>
                {!showSaleColumn ? (
                  <div className="assignee-column-empty">Không có quyền chọn Sale</div>
                ) : deduped.sales.length === 0 ? (
                  <div className="assignee-column-empty">Chưa có tài khoản Sale hợp lệ</div>
                ) : (
                  deduped.sales.map((sale) => {
                    const key: AssigneeKey = `sale:${sale.id}`;
                    const isSelected = value === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-assignee-key={key}
                        className={isSelected ? "assignee-option selected" : "assignee-option"}
                        onClick={() => choose(key)}
                      >
                        <span className="assignee-option-name">{sale.fullName}</span>
                        <small className="assignee-option-email">{sale.email}</small>
                      </button>
                    );
                  })
                )}
              </div>

              <div className="assignee-column" role="group" aria-label="NVVP">
                <div className="assignee-column-header">NVVP</div>
                {deduped.nvvps.length === 0 ? (
                  <div className="assignee-column-empty">{nvvpEmptyText}</div>
                ) : (
                  deduped.nvvps.map((nvvp) => {
                    const key: AssigneeKey = `nvvp:${nvvp.id}`;
                    const isSelected = value === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-assignee-key={key}
                        className={isSelected ? "assignee-option selected" : "assignee-option"}
                        onClick={() => choose(key)}
                      >
                        <span className="assignee-option-name">{nvvp.fullName}</span>
                        <small className="assignee-option-email">{nvvp.email}</small>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

