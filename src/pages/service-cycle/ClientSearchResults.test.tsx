import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { OngoingService } from "@/hooks/useOngoingServices";
// The history dialog needs the jobs provider, which this test does not exercise.
vi.mock("@/components/CustomerHistoryDialog", () => ({ CustomerHistoryDialog: () => null }));

import { ClientSearchResults } from "./ClientSearchResults";

const closed: OngoingService = {
  id: "db-inst-1", service_date: "2026-12-10", task_description: "התקנה · דנה — טל 1000", location: "",
  is_done: false, status_label: null, completion_status: "need_return", customer_id: null,
  customer_name: null, scheduled_date: "2026-12-10", phone: null, closed: true,
  technician_id: "t1", completion_notes: "חסר חלק",
};

describe("ClientSearchResults closed visits", () => {
  it("opens details with the technician notes and lets the manager fix the status", () => {
    const onUpdateService = vi.fn().mockResolvedValue(true);
    render(
      <ClientSearchResults
        results={{ ongoing: [closed], jobs: [], total: 1 }}
        onUpdateService={onUpdateService}
      />,
    );
    fireEvent.click(screen.getByLabelText("פרטי ביקור — התקנה · דנה — טל 1000"));
    expect(screen.getByText("חסר חלק")).toBeInTheDocument();
    expect(screen.getByText("דוד")).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText("עדכן סטטוס"));
    fireEvent.click(screen.getByText("בוצע"));
    expect(onUpdateService).toHaveBeenCalledWith("db-inst-1", { completion_status: "done" });
  });
});
