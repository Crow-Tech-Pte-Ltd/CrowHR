import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { punch } from "../../testing/attendance.ts";
import { createLeaveWorld, type LeaveWorld } from "../../testing/leave.ts";
import { attendanceSettings } from "../db/schema/attendance.ts";
import { canonicalStartTimes, defaultSettings, loadAttendanceSettings } from "./settings.ts";

/**
 * Attendance settings saved before request IDs were canonicalised can key a schedule's start time
 * by an ID in capitals, even under both spellings. They are read as one lowercase map: reading
 * never fails, and the timesheet uses the same map the settings screen shows.
 */
describe("attendance settings stored with schedule IDs in capitals", () => {
  let w: LeaveWorld;
  beforeEach(async () => {
    // Friday 13 Nov 2026, 10:00 SGT.
    w = await createLeaveWorld({ now: "2026-11-13T02:00:00.000Z" });
  });
  afterEach(() => w.close());

  const store = async (scheduleStartTimes: Record<string, string>) => {
    const { orgId: _o, updatedAt: _u, ...flat } = { ...defaultSettings(), orgId: w.orgId, updatedAt: new Date() };
    await w.deps.db
      .insert(attendanceSettings)
      .values({ orgId: w.orgId, ...flat, scheduleStartTimes, updatedAt: w.deps.clock.now() })
      .onConflictDoUpdate({ target: attendanceSettings.orgId, set: { scheduleStartTimes } });
  };
  const view = async () => {
    const res = await (await w.as("owner")).get("/api/v1/attendance/settings");
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as { scheduleStartTimes: Record<string, string> };
  };

  it("a single capitalised key is read in lowercase, in the settings view and in the timesheet", async () => {
    // Staff work the default schedule; this start time is 10:00 rather than the default 09:00.
    await store({ [w.scheduleId.toUpperCase()]: "10:00" });
    expect((await view()).scheduleStartTimes).toEqual({ [w.scheduleId]: "10:00" });
    expect((await loadAttendanceSettings(w.deps.db, w.orgId)).scheduleStartTimes).toEqual({ [w.scheduleId]: "10:00" });
    const staff = await w.as("staff");
    const sent = "2026-11-13T02:00:00.000Z";
    await punch(staff, "in", "2026-11-12T01:40:00.000Z", { sentAt: sent, queued: true }); // 09:40 SGT
    await punch(staff, "out", "2026-11-12T10:00:00.000Z", { sentAt: sent, queued: true });
    const res = await staff.get("/api/v1/attendance/timesheet?from=2026-11-12&to=2026-11-12");
    expect(res.status).toBe(200);
    const day = ((await res.json()) as { days: { lateMinutes: number }[] }).days[0];
    expect(day?.lateMinutes).toBe(0); // on time for 10:00; late by 40 minutes if the 09:00 default were used
  });

  it("both spellings of one schedule never fail a read: the lowercase key wins", async () => {
    await store({ [w.scheduleId.toUpperCase()]: "08:00", [w.scheduleId]: "10:30" });
    expect((await view()).scheduleStartTimes).toEqual({ [w.scheduleId]: "10:30" });
    expect((await loadAttendanceSettings(w.deps.db, w.orgId, w.deps.logger)).scheduleStartTimes).toEqual({
      [w.scheduleId]: "10:30",
    });
    const logged = w.deps.logger.entries.filter((e) => /start times/i.test(e.message));
    expect(logged.length).toBeGreaterThan(0);
    expect(logged[0]).toMatchObject({ level: "warn", orgId: w.orgId, scheduleId: w.scheduleId });
  });

  it("saving the settings again writes the lowercase map, and a request naming one ID twice is still a 400", async () => {
    await store({ [w.scheduleId.toUpperCase()]: "10:00" });
    const owner = await w.as("owner");
    const current = (await (await owner.get("/api/v1/attendance/settings")).json()) as Record<string, unknown>;
    const body = {
      locationMode: current.locationMode,
      offices: current.offices,
      locationEnforcement: current.locationEnforcement,
      allowedIps: current.allowedIps,
      ipEnforcement: current.ipEnforcement,
      pdpaNotice: current.pdpaNotice,
      defaultStartTime: current.defaultStartTime,
      scheduleStartTimes: current.scheduleStartTimes,
      breakMinutes: current.breakMinutes,
      lateGraceMinutes: current.lateGraceMinutes,
      earlyOutGraceMinutes: current.earlyOutGraceMinutes,
      skewThresholdSeconds: current.skewThresholdSeconds,
      otBlockMinutes: current.otBlockMinutes,
      otMinimumMinutes: current.otMinimumMinutes,
    };
    expect((await owner.put("/api/v1/attendance/settings", body)).status).toBe(200);
    const [row] = await w.deps.db.select().from(attendanceSettings).where(eq(attendanceSettings.orgId, w.orgId));
    expect(row?.scheduleStartTimes).toEqual({ [w.scheduleId]: "10:00" });
    const twice = await owner.put("/api/v1/attendance/settings", {
      ...body,
      scheduleStartTimes: { [w.scheduleId.toUpperCase()]: "08:00", [w.scheduleId]: "10:00" },
    });
    expect(twice.status).toBe(400);
  });
});

describe("canonicalStartTimes", () => {
  const id = "01a18f78-7a80-7bf0-8566-0113bb827b62";
  it("lowercases keys; on a collision the lowercase key wins, else the first original key in sorted order", () => {
    expect(canonicalStartTimes({ [id.toUpperCase()]: "10:00" })).toEqual({ [id]: "10:00" });
    expect(canonicalStartTimes({ [id.toUpperCase()]: "08:00", [id]: "10:30" })).toEqual({ [id]: "10:30" });
    const mixed = "01A18F78-7a80-7bf0-8566-0113bb827b62";
    expect(canonicalStartTimes({ [id.toUpperCase()]: "08:00", [mixed]: "09:30" })).toEqual({ [id]: "08:00" });
    expect(canonicalStartTimes({ [mixed]: "09:30", [id.toUpperCase()]: "08:00" })).toEqual({ [id]: "08:00" });
    expect(canonicalStartTimes({})).toEqual({});
  });

  it("reports each collision once, naming the kept and dropped spellings", () => {
    const seen: unknown[] = [];
    canonicalStartTimes({ [id.toUpperCase()]: "08:00", [id]: "10:30" }, (c) => seen.push(c));
    expect(seen).toEqual([{ scheduleId: id, kept: id, dropped: [id.toUpperCase()] }]);
  });
});
