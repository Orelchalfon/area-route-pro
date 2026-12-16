import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { OngoingService } from "@/hooks/useOngoingServices";
import { MonthListView } from "./MonthViews";

const service = (over: Partial<OngoingService>): OngoingService => ({
  id: "s", service_date: "2026-12-01", task_description: "משימה", location: "",
  is_done: null, status_label: null, completion_status: null,
  customer_id: null, customer_name: null, scheduled_date: null, phone: null,
  ...over,
});

describe("MonthListView grouping", () => {
  it("lists a visited service under its visit day and others under the service date", () => {
    render(
      <MonthListView
        services={[
          service({ id: "a", task_description: "ביקור שבוצע", service_date: "2026-07-26", scheduled_date: "2026-12-01", completion_status: "done" }),
          service({ id: "b", task_description: "טרם שובץ", service_date: "2026-12-02" }),
        ]}
      />,
    );

    const day = (text: string) => screen.getByText(text).closest(".bg-card") as HTMLElement;
    expect(within(day("ביקור שבוצע")).getByText(/01\/12\/2026/)).toBeInTheDocument();
    expect(within(day("טרם שובץ")).getByText(/02\/12\/2026/)).toBeInTheDocument();
  });
});

describe("MonthListView closed visits", () => {
  const closed = service({
    id: "db-malf-1", task_description: "תקלה · רודי — נזילה", closed: true, scheduled_date: "2026-12-10",
    completion_status: "need_return", technician_id: "t1", completion_notes: "חסר חלק, חוזרים ביום ג",
  });

  it("opens the technician notes when a visit is clicked", () => {
    render(<MonthListView services={[closed]} />);
    fireEvent.click(screen.getByText("תקלה · רודי — נזילה"));
    expect(screen.getByText("חסר חלק, חוזרים ביום ג")).toBeInTheDocument();
    expect(screen.getByText("דוד")).toBeInTheDocument();
  });

  it("lets the manager change the status of a closed visit", () => {
    const onUpdateService = vi.fn().mockResolvedValue(true);
    render(<MonthListView services={[closed]} onUpdateService={onUpdateService} />);
    fireEvent.click(screen.getByLabelText(/עדכן סטטוס/));
    fireEvent.click(screen.getByText("בוצע"));
    expect(onUpdateService).toHaveBeenCalledWith("db-malf-1", { completion_status: "done" });
  });
});
