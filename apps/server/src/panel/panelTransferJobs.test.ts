import { describe, expect, test } from "bun:test";
import {
  beginPanelTransferJob,
  finishPanelTransferJob,
  getActivePanelTransferJob,
} from "./panelTransferJobs";

describe("panelTransferJobs activeJob", () => {
  test("getActivePanelTransferJob returns running job kind and id", () => {
    const id = beginPanelTransferJob("promote");
    expect(getActivePanelTransferJob()).toEqual({ id, kind: "promote" });
    finishPanelTransferJob(id, {}, true);
    expect(getActivePanelTransferJob()).toBeNull();
  });
});