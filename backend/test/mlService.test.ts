// Unit tests for the ML service client (src/lib/mlService.ts).
// Tests appliance fuzzy matching, prediction handling, registered device association,
// and the "Unregistered Load" tagging workflow.

import { jest, describe, it, expect, beforeEach } from "@jest/globals";

type AnyFn = (...args: any[]) => any;

const prismaMock = {
  device: {
    findMany: jest.fn<AnyFn>(),
    findFirst: jest.fn<AnyFn>(),
    create: jest.fn<AnyFn>(),
    update: jest.fn<AnyFn>(),
    updateMany: jest.fn<AnyFn>(),
  },
  alert: {
    create: jest.fn<AnyFn>(),
  },
};

jest.unstable_mockModule("../src/lib/prisma.ts", () => ({
  prisma: prismaMock,
}));

// Import after unstable_mockModule
const mlService = await import("../src/lib/mlService.ts");

describe("matchesAppliance fuzzy matching", () => {
  it("matches Air Conditioner variants", () => {
    expect(mlService.matchesAppliance("Air Conditioner", "Living Room Aircon", "Cooling")).toBe(true);
    expect(mlService.matchesAppliance("Air Conditioner", "Master Bed AC", "Cooling")).toBe(true);
    expect(mlService.matchesAppliance("Air Conditioner", "Inverter Air Conditioner", null)).toBe(true);
    expect(mlService.matchesAppliance("Air Conditioner", "Desk Fan", "Ventilation")).toBe(false);
  });

  it("matches Refrigerator variants", () => {
    expect(mlService.matchesAppliance("Refrigerator", "Kitchen Fridge", "Kitchen")).toBe(true);
    expect(mlService.matchesAppliance("Refrigerator", "Samsung Refrigerator", null)).toBe(true);
    expect(mlService.matchesAppliance("Refrigerator", "Microwave Oven", "Kitchen")).toBe(false);
  });

  it("matches Light Bulb variants", () => {
    expect(mlService.matchesAppliance("Light Bulb", "Living Room Chandelier", "Lighting")).toBe(true);
    expect(mlService.matchesAppliance("Light Bulb", "Desk Lamp", null)).toBe(true);
    expect(mlService.matchesAppliance("Light Bulb", "LED Bulb", null)).toBe(true);
    expect(mlService.matchesAppliance("Light Bulb", "Water Kettle", "Kitchen")).toBe(false);
  });

  it("matches Cellphone charger variants", () => {
    expect(
      mlService.matchesAppliance("Cellphone SAMSUNG A14 5G 10watts", "Phone Charger", "Electronics")
    ).toBe(true);
    expect(
      mlService.matchesAppliance("Cellphone SAMSUNG A14 5G 10watts", "Samsung Charger", null)
    ).toBe(true);
    expect(
      mlService.matchesAppliance("Cellphone SAMSUNG A14 5G 10watts", "iPhone Fast Charger", null)
    ).toBe(true);
    expect(
      mlService.matchesAppliance("Cellphone SAMSUNG A14 5G 10watts", "Powerbank", null)
    ).toBe(true);
    expect(
      mlService.matchesAppliance("Cellphone SAMSUNG A14 5G 10watts", "Aircon", "Cooling")
    ).toBe(false);
    expect(
      mlService.matchesAppliance("Cellphone SAMSUNG A14 5G 10watts", "Laptop Charger", null)
    ).toBe(false);
  });

  it("matches comprehensive Laptop search strings and avoids false AC matches", () => {
    expect(mlService.matchesAppliance("Laptop", "MacBook Pro", null)).toBe(true);
    expect(mlService.matchesAppliance("Laptop", "Lenovo ThinkPad", null)).toBe(true);
    expect(mlService.matchesAppliance("Laptop", "Dell XPS 15", null)).toBe(true);
    expect(mlService.matchesAppliance("Laptop", "Work Notebook", null)).toBe(true);
    expect(mlService.matchesAppliance("Laptop", "Asus ROG", null)).toBe(true);
    expect(mlService.matchesAppliance("Laptop", "Study Computer", null)).toBe(true);
    expect(mlService.matchesAppliance("Laptop", "Chromebook", null)).toBe(true);
    expect(mlService.matchesAppliance("Laptop", "My Lapotp", null)).toBe(true);
    expect(mlService.matchesAppliance("Laptop", "Desk Rig", "Computing")).toBe(true);
    expect(mlService.matchesAppliance("Air Conditioner", "MacBook Pro", null)).toBe(false);
    expect(mlService.matchesAppliance("Light Bulb", "MacBook Pro", null)).toBe(false);
  });

  it("matches extended household synonyms and respects word boundaries", () => {
    expect(mlService.matchesAppliance("Air Conditioner", "Split Type Daikin", null)).toBe(true);
    expect(mlService.matchesAppliance("Air Conditioner", "Master Bed A/C", null)).toBe(true);
    expect(mlService.matchesAppliance("Refrigerator", "Kitchen Ref", "Kitchen")).toBe(true);
    expect(mlService.matchesAppliance("Refrigerator", "Condura Freezer", null)).toBe(true);
    expect(mlService.matchesAppliance("Light Bulb", "Ceiling LED", null)).toBe(true);
    expect(mlService.matchesAppliance("Light Bulb", "Sala Ilaw", null)).toBe(true);
    expect(mlService.matchesAppliance("Electric Kettle", "Water Boiler", null)).toBe(true);
    expect(mlService.matchesAppliance("Electric Kettle", "Coffee Maker", null)).toBe(true);
    expect(mlService.matchesAppliance("Electric Kettle", "Kitchen Ref", "Kitchen")).toBe(false);
    expect(mlService.matchesAppliance("Electric Fan", "Stand Fan", null)).toBe(true);
    expect(mlService.matchesAppliance("Television", "Living Room Smart TV", null)).toBe(true);
    expect(mlService.matchesAppliance("Rice Cooker", "Kitchen Rice Cooker", "Kitchen")).toBe(true);
    expect(mlService.matchesAppliance("Rice Cooker", "Electric Kettle", "Kitchen")).toBe(false);
    expect(mlService.matchesAppliance("Electric Kettle", "Rice Cooker", "Kitchen")).toBe(false);
    expect(mlService.resolveCleanApplianceLabel("Rice Cooker")).toBe("Rice Cooker");
    expect(mlService.matchesAppliance("Electric Iron", "Philips Steam Iron", "Laundry")).toBe(true);
    expect(mlService.matchesAppliance("Electric Iron", "Plantsa", null)).toBe(true);
    expect(mlService.matchesAppliance("Electric Iron", "Electric Kettle", "Kitchen")).toBe(false);
    expect(mlService.matchesAppliance("Electric Kettle", "Electric Iron", "Laundry")).toBe(false);
    expect(mlService.matchesAppliance("Rice Cooker", "Electric Iron", "Laundry")).toBe(false);
    expect(mlService.resolveCleanApplianceLabel("Electric Iron")).toBe("Electric Iron");
  });
});

describe("matchOrTagDevice", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns null for negligible standby power (< 5W) without anomaly", async () => {
    const res = await mlService.matchOrTagDevice(
      1,
      {
        cluster: 1,
        interpretation: "Standby / Idle",
        dominant_appliance: "Refrigerator",
        nearest_distance: 0.2,
        distance_threshold: 1.5,
        is_anomaly: false,
        alert_level: "normal",
        message: "Normal",
      },
      2.1
    );

    expect(res).toBeNull();
    expect(prismaMock.device.findMany).not.toHaveBeenCalled();
  });

  it("associates reading with registered device when dominant appliance matches", async () => {
    prismaMock.device.findMany.mockResolvedValue([
      { id: 10, name: "Master Bedroom Aircon", category: "Cooling", status: "IDLE" },
    ]);
    prismaMock.device.update.mockResolvedValue({});

    const res = await mlService.matchOrTagDevice(
      1,
      {
        cluster: 2,
        interpretation: "High Continuous Load (Air Conditioner)",
        dominant_appliance: "Air Conditioner",
        nearest_distance: 0.5,
        distance_threshold: 1.5,
        is_anomaly: false,
        alert_level: "normal",
        message: "Normal",
      },
      630.0
    );

    expect(res).not.toBeNull();
    expect(res?.deviceId).toBe(10);
    expect(res?.deviceName).toBe("Master Bedroom Aircon");
    expect(res?.isUnregistered).toBe(false);
    expect(prismaMock.device.update).toHaveBeenCalledWith({
      where: { id: 10 },
      data: { status: "ACTIVE" },
    });
    expect(prismaMock.device.create).not.toHaveBeenCalled();
  });

  it("checks disabled/OFF user devices and activates them when detected without creating a new device", async () => {
    prismaMock.device.findMany.mockResolvedValue([
      {
        id: 25,
        name: "MacBook Pro",
        category: "Electronics",
        status: "OFF",
        enabled: false,
        ratedWatts: 0,
      },
    ]);
    prismaMock.device.update.mockResolvedValue({});

    const res = await mlService.matchOrTagDevice(
      1,
      {
        cluster: 0,
        interpretation: "Laptop (NILM delta P vs delta Q Event)",
        dominant_appliance: "Laptop",
        nearest_distance: 0.3,
        distance_threshold: 2.7,
        is_anomaly: false,
        alert_level: "normal",
        message: "Normal",
      },
      64.0
    );

    expect(prismaMock.device.findMany).toHaveBeenCalledWith({
      where: {
        userId: 1,
        name: { not: "Unregistered Load" },
      },
    });
    expect(res).not.toBeNull();
    expect(res?.deviceId).toBe(25);
    expect(res?.deviceName).toBe("MacBook Pro");
    expect(res?.isUnregistered).toBe(false);
    expect(res?.dominantAppliance).toBe("Laptop");
    expect(prismaMock.device.update).toHaveBeenCalledWith({
      where: { id: 25 },
      data: {
        status: "ACTIVE",
        enabled: true,
        ratedWatts: 64,
      },
    });
    expect(prismaMock.device.create).not.toHaveBeenCalled();
  });

  it("picks the closest matching user device on multi-appliance cluster labels", async () => {
    prismaMock.device.findMany.mockResolvedValue([
      { id: 31, name: "Desk LED Bulb", category: "Lighting", status: "IDLE", enabled: true, ratedWatts: 7 },
      { id: 32, name: "Lenovo ThinkPad", category: "Electronics", status: "IDLE", enabled: true, ratedWatts: 65 },
    ]);
    prismaMock.device.update.mockResolvedValue({});

    const res = await mlService.matchOrTagDevice(
      1,
      {
        cluster: 0,
        interpretation: "Computing / Laptop Load (Refrigerator / Small Electronics / Laptop / Light Bulb)",
        dominant_appliance: "Refrigerator / Small Electronics / Laptop / Light Bulb",
        nearest_distance: 0.9,
        distance_threshold: 2.7,
        is_anomaly: false,
        alert_level: "normal",
        message: "Normal",
      },
      64.0
    );

    expect(res?.deviceId).toBe(32);
    expect(res?.deviceName).toBe("Lenovo ThinkPad");
    expect(res?.isUnregistered).toBe(false);
    expect(prismaMock.device.create).not.toHaveBeenCalled();
  });

  it("tags matched user device even on anomaly without creating a new device", async () => {
    prismaMock.device.findMany.mockResolvedValue([
      { id: 40, name: "ThinkPad", category: "Computing", status: "IDLE", enabled: true, ratedWatts: 65 },
    ]);
    prismaMock.device.update.mockResolvedValue({});
    prismaMock.alert.create.mockResolvedValue({
      id: 2,
      type: "CRITICAL",
      title: "Electrical Anomaly Detected",
      description: "...",
      read: false,
      createdAt: new Date(),
    });

    const res = await mlService.matchOrTagDevice(
      1,
      {
        cluster: 0,
        interpretation: "Laptop",
        dominant_appliance: "Laptop",
        nearest_distance: 4.2,
        distance_threshold: 2.7,
        is_anomaly: true,
        alert_level: "warning",
        message: "Anomaly",
      },
      120.0,
      true
    );

    expect(res?.deviceId).toBe(40);
    expect(res?.isUnregistered).toBe(false);
    expect(res?.isAnomaly).toBe(true);
    expect(prismaMock.device.update).toHaveBeenCalledWith({
      where: { id: 40 },
      data: { status: "ACTIVE" },
    });
    expect(prismaMock.device.create).not.toHaveBeenCalled();
    expect(prismaMock.alert.create).toHaveBeenCalledTimes(1);
  });

  it("returns null for negligible standby power (< 5W) even if anomaly flag is true", async () => {
    const res = await mlService.matchOrTagDevice(
      1,
      {
        cluster: 1,
        interpretation: "Zero AC Baseline Anomaly",
        dominant_appliance: "Laptop",
        nearest_distance: 3.5,
        distance_threshold: 1.5,
        is_anomaly: true,
        alert_level: "warning",
        message: "Anomaly",
      },
      0.0
    );

    expect(res).toBeNull();
    expect(prismaMock.device.findMany).not.toHaveBeenCalled();
    expect(prismaMock.alert.create).not.toHaveBeenCalled();
  });

  it("never creates a device instance when no user device matches", async () => {
    prismaMock.device.findMany.mockResolvedValue([
      { id: 10, name: "Master Bedroom Aircon", category: "Cooling", status: "IDLE" },
    ]);
    prismaMock.alert.create.mockResolvedValue({
      id: 1,
      type: "INFO",
      title: "Phone Charger Detected",
      description: "...",
      read: false,
      createdAt: new Date(),
    });

    const res = await mlService.matchOrTagDevice(
      1,
      {
        cluster: 5,
        interpretation: "Low-Power Device / Charging (Cellphone SAMSUNG A14 5G 10watts)",
        dominant_appliance: "Cellphone SAMSUNG A14 5G 10watts",
        nearest_distance: 0.6,
        distance_threshold: 1.5,
        is_anomaly: false,
        alert_level: "normal",
        message: "Normal",
      },
      8.5,
      true
    );

    expect(res).not.toBeNull();
    expect(res?.deviceId).toBeNull();
    expect(res?.deviceName).toBe("Phone Charger");
    expect(res?.dominantAppliance).toBe("Phone Charger");
    expect(res?.isUnregistered).toBe(true);
    expect(prismaMock.device.create).not.toHaveBeenCalled();
    expect(prismaMock.alert.create).toHaveBeenCalledTimes(1);
  });
});
