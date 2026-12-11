jest.mock('wled-client', () => ({ WLEDClient: jest.fn() }));

import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WLEDClient } from 'wled-client';
import { WledWsHomebridgePlatform } from '../src/WledWsHomebridgePlatform';
import { WledWsPlatformAccessory } from '../src/WledWsPlatformAccessory';

const homebridgeEntry = require.resolve('homebridge');
const homebridgeRequire = createRequire(homebridgeEntry);
let hap: any;
let PlatformAccessoryClass: any;

beforeAll(async () => {
  let hapPath: string;
  try {
    hapPath = homebridgeRequire.resolve('@homebridge/hap-nodejs');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') {
      throw error;
    }
    hapPath = homebridgeRequire.resolve('hap-nodejs');
  }
  const imported = await import(pathToFileURL(hapPath).href);
  hap = imported.default ?? imported;
  const paModule = await import(
    pathToFileURL(join(dirname(homebridgeEntry), 'platformAccessory.js')).href
  );
  PlatformAccessoryClass = paModule.PlatformAccessory ?? paModule.default?.PlatformAccessory;
});

const createClient = () =>
  Object.assign(new EventEmitter(), {
    init: jest.fn().mockResolvedValue(true),
    disconnect: jest.fn(),
    setColor: jest.fn().mockResolvedValue(undefined),
    updateState: jest.fn().mockResolvedValue(undefined),
    turnOff: jest.fn().mockResolvedValue(undefined),
    WSAPI: {
      websocket: Object.assign(new EventEmitter(), {
        ping: jest.fn(),
        terminate: jest.fn(),
      }),
    },
    state: {
      on: true,
      liveDataOverride: 1,
      brightness: 100,
      mainSegmentId: 1,
      segments: [
        { id: 0, start: 0, stop: 14, brightness: 78, colors: [[255, 136, 122, 0]], effectId: 0 },
        { id: 1, start: 14, stop: 54, brightness: 255, colors: [[255, 136, 122, 0]], effectId: 0 },
      ],
      presetId: -1,
      playlistId: -1,
    },
    info: {
      brand: 'GLEDOPTO',
      product: 'GL-C-010WL-D',
      version: '0.15.1',
      mac: '04b2478a3ef8',
      leds: { lightCapabilities: 3 },
    },
    effects: ['Solid', 'Blink', 'Breathe', 'Wipe', 'Colorloop', 'Rainbow', 'Candle'],
    presets: {
      '1': { name: 'Solid', on: true, segments: [] },
    },
  });

describe('Apple Home polish with real HAP services', () => {
  const log = { info: jest.fn(), error: jest.fn(), debug: jest.fn() };
  let client: ReturnType<typeof createClient>;
  let instance: WledWsPlatformAccessory;
  let updatePlatformAccessories: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    client = createClient();
    (WLEDClient as unknown as jest.Mock).mockImplementation(() => client);
    updatePlatformAccessories = jest.fn();
  });

  afterEach(() => {
    instance?.disconnect();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('sets Lightbulb name, valid initial FirmwareRevision, ServiceLabel, ConfiguredName, and unique ServiceLabelIndex', async () => {
    const platform = {
      Service: hap.Service,
      Characteristic: hap.Characteristic,
      log,
      api: { hap, updatePlatformAccessories },
    };
    const accessory: any = new hap.Accessory(
      'WLED TV Bench',
      hap.uuid.generate('wled-polish-test'),
    );
    accessory.context = {
      device: {
        name: 'WLED TV Bench',
        address: 'wled-8a3ef8.local',
        effects: 'Breathe,Colorloop,Rainbow,Candle',
        presets: '',
        showRealTimeModeButton: true,
        resetRealTimeModeAfterStream: true,
      },
    };

    instance = new WledWsPlatformAccessory(platform as any, log as any, accessory, false);

    // Must NOT call updatePlatformAccessories synchronously during constructor (before registration)
    expect(updatePlatformAccessories).not.toHaveBeenCalled();

    // Initial FirmwareRevision is valid semver '0.0.0'
    const infoService = accessory.getService(hap.Service.AccessoryInformation);
    expect(infoService.getCharacteristic(hap.Characteristic.FirmwareRevision).value).toBe('0.0.0');

    // Lightbulb service received the controller name as displayName and ConfiguredName
    const lightbulb = accessory.getService(hap.Service.Lightbulb);
    expect(lightbulb.displayName).toBe('WLED TV Bench');
    expect(lightbulb.getCharacteristic(hap.Characteristic.Name).value).toBe('WLED TV Bench');
    expect(lightbulb.getCharacteristic(hap.Characteristic.ConfiguredName).value).toBe('WLED TV Bench');
    expect(lightbulb.getCharacteristic(hap.Characteristic.ServiceLabelIndex).value).toBe(1);

    // ServiceLabel uses ARABIC_NUMERALS
    const serviceLabel = accessory.getService(hap.Service.ServiceLabel);
    expect(serviceLabel).toBeDefined();
    expect(serviceLabel.getCharacteristic(hap.Characteristic.ServiceLabelNamespace).value)
      .toBe(hap.Characteristic.ServiceLabelNamespace.ARABIC_NUMERALS);

    // Ambilight switch has ConfiguredName and index 2
    const liveSwitch = accessory.getServiceById(hap.Service.Switch, 'WLED-LIVE');
    expect(liveSwitch.getCharacteristic(hap.Characteristic.ConfiguredName).value).toBe('Ambilight');
    expect(liveSwitch.getCharacteristic(hap.Characteristic.ServiceLabelIndex).value).toBe(2);

    // Info and effects arrive -> updates accessory info, adds 4 effect switches, persists cache
    client.emit('open');
    await new Promise<void>(jest.requireActual('node:timers').setImmediate);
    client.emit('update:state');
    client.emit('update:info');
    expect(infoService.getCharacteristic(hap.Characteristic.Manufacturer).value).toBe('GLEDOPTO');
    expect(infoService.getCharacteristic(hap.Characteristic.Model).value).toBe('GL-C-010WL-D');
    expect(infoService.getCharacteristic(hap.Characteristic.FirmwareRevision).value).toBe('0.15.1');
    expect(infoService.getCharacteristic(hap.Characteristic.SerialNumber).value).toBe('04b2478a3ef8');
    expect(updatePlatformAccessories).toHaveBeenCalledWith([accessory]);

    updatePlatformAccessories.mockClear();
    client.emit('update:effects');
    expect(updatePlatformAccessories).toHaveBeenCalledWith([accessory]);

    const expectedEffects = [
      { subtype: 'WLED-EFFECT-2', name: 'Breathe', index: 3 },
      { subtype: 'WLED-EFFECT-4', name: 'Colorloop', index: 4 },
      { subtype: 'WLED-EFFECT-5', name: 'Rainbow', index: 5 },
      { subtype: 'WLED-EFFECT-6', name: 'Candle', index: 6 },
    ];
    for (const item of expectedEffects) {
      const sw = accessory.getServiceById(hap.Service.Switch, item.subtype);
      expect(sw).toBeDefined();
      expect(sw.getCharacteristic(hap.Characteristic.Name).value).toBe(item.name);
      expect(sw.getCharacteristic(hap.Characteristic.ConfiguredName).value).toBe(item.name);
      expect(sw.getCharacteristic(hap.Characteristic.ServiceLabelIndex).value).toBe(item.index);
    }

    // Re-receiving identical effects must not trigger unnecessary updatePlatformAccessories writes
    updatePlatformAccessories.mockClear();
    client.emit('update:effects');
    expect(updatePlatformAccessories).not.toHaveBeenCalled();

    // Real HAP write test on Solid-reverting effect switch
    const candleOn = accessory
      .getServiceById(hap.Service.Switch, 'WLED-EFFECT-6')
      .getCharacteristic(hap.Characteristic.On);
    await candleOn.handleSetRequest(true);
    jest.advanceTimersByTime(0);
    expect(candleOn.value).toBe(true);
    expect(client.updateState).toHaveBeenCalledWith({
      on: true,
      segments: [
        { id: 0, effectId: 6 },
        { id: 1, effectId: 6 },
      ],
    });

    await candleOn.handleSetRequest(false);
    jest.advanceTimersByTime(0);
    expect(candleOn.value).toBe(false);
    expect(client.updateState).toHaveBeenLastCalledWith({
      segments: [
        { id: 0, effectId: 0 },
        { id: 1, effectId: 0 },
      ],
    });

    // Real HAP concurrent Hue + Saturation write coalesces into one multi-segment setColor
    const hueChar = lightbulb.getCharacteristic(hap.Characteristic.Hue);
    const satChar = lightbulb.getCharacteristic(hap.Characteristic.Saturation);
    await Promise.all([
      hueChar.handleSetRequest(123),
      satChar.handleSetRequest(45),
    ]);
    expect(client.setColor).toHaveBeenCalledTimes(1);
    expect(client.setColor).toHaveBeenCalledWith([140, 255, 146], {
      segmentId: [0, 1],
    });
    expect(hueChar.value).toBe(123);
    expect(satChar.value).toBe(45);
  });

  it('keeps Solid effect switch on when turned off with turnOffWledWithEffect=false', async () => {
    const platform = {
      Service: hap.Service,
      Characteristic: hap.Characteristic,
      log,
      api: { hap, updatePlatformAccessories },
    };
    const accessory: any = new hap.Accessory(
      'WLED Solid Test',
      hap.uuid.generate('wled-solid-effect-test'),
    );
    accessory.context = {
      device: {
        name: 'WLED Solid Test',
        address: 'wled-8a3ef8.local',
        effects: 'Solid,Breathe',
        turnOffWledWithEffect: false,
      },
    };
    instance = new WledWsPlatformAccessory(platform as any, log as any, accessory, false);
    client.emit('open');
    await new Promise<void>(jest.requireActual('node:timers').setImmediate);
    client.emit('update:state');
    client.emit('update:effects');

    const solidOn = accessory
      .getServiceById(hap.Service.Switch, 'WLED-EFFECT-0')
      .getCharacteristic(hap.Characteristic.On);
    expect(solidOn.value).toBe(true);

    await solidOn.handleSetRequest(false);
    jest.advanceTimersByTime(0);
    expect(client.turnOff).not.toHaveBeenCalled();
    expect(solidOn.value).toBe(true);
  });

  it('preserves user-customized ConfiguredName on restored services', async () => {
    const platform = {
      Service: hap.Service,
      Characteristic: hap.Characteristic,
      log,
      api: { hap, updatePlatformAccessories },
    };
    const accessory: any = new hap.Accessory(
      'WLED TV Bench',
      hap.uuid.generate('wled-custom-name-test'),
    );
    const lb = accessory.addService(hap.Service.Lightbulb, 'WLED TV Bench');
    lb.addOptionalCharacteristic(hap.Characteristic.ConfiguredName);
    lb.setCharacteristic(hap.Characteristic.ConfiguredName, 'Living Room Strip');
    accessory.context = {
      device: {
        name: 'WLED TV Bench',
        address: 'wled-8a3ef8.local',
      },
    };

    instance = new WledWsPlatformAccessory(platform as any, log as any, accessory, false);

    expect(lb.getCharacteristic(hap.Characteristic.ConfiguredName).value).toBe('Living Room Strip');
  });

  it('sets Categories.LIGHTBULB when creating new accessories and restoring cached accessories', () => {
    const createdAccessories: any[] = [];
    const registerPlatformAccessories = jest.fn();
    const unregisterPlatformAccessories = jest.fn();
    let launchCallback: (() => void) | undefined;

    const api = {
      hap,
      on: jest.fn((event: string, cb: () => void) => {
        if (event === 'didFinishLaunching') {
          launchCallback = cb;
        }
      }),
      updatePlatformAccessories,
      registerPlatformAccessories,
      unregisterPlatformAccessories,
      platformAccessory: jest.fn((name: string, uuid: string, category?: number) => {
        const acc: any = new hap.Accessory(name, uuid);
        acc.category = category;
        acc.context = {};
        createdAccessories.push(acc);
        return acc;
      }),
    };

    const cached: any = new hap.Accessory('Old Name', hap.uuid.generate('192.168.1.2'));
    cached.category = hap.Categories.OTHER;
    cached.context = { device: { name: 'Old Name', address: '192.168.1.2' } };

    const platform = new WledWsHomebridgePlatform(
      log as any,
      {
        name: 'wled-ws',
        logging: false,
        controllers: [
          { name: 'New Strip', address: '192.168.1.1' },
          { name: 'Restored Strip', address: '192.168.1.2' },
        ],
      } as any,
      api as any,
    );

    platform.configureAccessory(cached);
    launchCallback!();

    expect(createdAccessories[0].category).toBe(hap.Categories.LIGHTBULB);
    expect(registerPlatformAccessories).toHaveBeenCalledWith('homebridge-wled-ws', 'wled-ws', [
      createdAccessories[0],
    ]);
    expect(cached.category).toBe(hap.Categories.LIGHTBULB);
    expect(cached.displayName).toBe('Restored Strip');
    expect(updatePlatformAccessories).toHaveBeenCalledWith([cached]);

    platform.disconnectDevices();
  });

  it('persists LIGHTBULB category, Lightbulb displayName, valid cached AccessoryInformation, and avoids duplicate optionalCharacteristics on real PlatformAccessory serialization', () => {
    const legacy = new PlatformAccessoryClass(
      'Old Bench',
      hap.uuid.generate('wled-8a3ef8.local'),
      hap.Categories.OTHER,
    );
    legacy._associatedPlugin = 'homebridge-wled-ws';
    legacy._associatedPlatform = 'wled-ws';
    legacy.context = {
      device: { name: 'Old Bench', address: 'wled-8a3ef8.local', presets: 'Solid' },
    };
    // Simulate legacy upstream Lightbulb created without a displayName and invalid FirmwareRevision '0'
    legacy.addService(hap.Service.Lightbulb);
    legacy
      .getService(hap.Service.AccessoryInformation)
      .setCharacteristic(hap.Characteristic.Manufacturer, 'GLEDOPTO')
      .setCharacteristic(hap.Characteristic.Model, 'GL-C-010WL-D')
      .setCharacteristic(hap.Characteristic.SerialNumber, '04b2478a3ef8')
      .setCharacteristic(hap.Characteristic.FirmwareRevision, '0');
    // Cached preset before cached effect in services array
    const cachedPreset = legacy.addService(hap.Service.Switch, 'Solid', 'WLED-PRESET-1');
    cachedPreset.addOptionalCharacteristic(hap.Characteristic.ConfiguredName);
    cachedPreset.setCharacteristic(hap.Characteristic.ConfiguredName, 'Solid');
    legacy.addService(hap.Service.Switch, 'Breathe', 'WLED-EFFECT-2');

    const serializedLegacy = PlatformAccessoryClass.serialize(legacy);
    expect(serializedLegacy.category).toBe(hap.Categories.OTHER);

    const restored = PlatformAccessoryClass.deserialize(serializedLegacy);
    let launchCallback: (() => void) | undefined;
    const api = {
      hap,
      on: jest.fn((event: string, cb: () => void) => {
        if (event === 'didFinishLaunching') {
          launchCallback = cb;
        }
      }),
      updatePlatformAccessories,
      registerPlatformAccessories: jest.fn(),
      unregisterPlatformAccessories: jest.fn(),
      platformAccessory: PlatformAccessoryClass,
    };

    const platform = new WledWsHomebridgePlatform(
      log as any,
      {
        name: 'wled-ws',
        logging: false,
        controllers: [
          {
            name: 'WLED TV Bench',
            address: 'wled-8a3ef8.local',
            effects: 'Breathe',
            presets: 'Solid',
          },
        ],
      } as any,
      api as any,
    );

    platform.configureAccessory(restored);
    launchCallback!();

    const serializedAfterRestore = PlatformAccessoryClass.serialize(restored);
    expect(serializedAfterRestore.category).toBe(hap.Categories.LIGHTBULB);
    expect(serializedAfterRestore.displayName).toBe('WLED TV Bench');

    const lbJson = serializedAfterRestore.services.find((s: any) => s.constructorName === 'Lightbulb');
    expect(lbJson.displayName).toBe('WLED TV Bench');

    // Valid cached hardware metadata preserved offline; invalid FirmwareRevision '0' normalized to '0.0.0'
    const infoService = restored.getService(hap.Service.AccessoryInformation);
    expect(infoService.getCharacteristic(hap.Characteristic.Manufacturer).value).toBe('GLEDOPTO');
    expect(infoService.getCharacteristic(hap.Characteristic.Model).value).toBe('GL-C-010WL-D');
    expect(infoService.getCharacteristic(hap.Characteristic.SerialNumber).value).toBe('04b2478a3ef8');
    expect(infoService.getCharacteristic(hap.Characteristic.FirmwareRevision).value).toBe('0.0.0');

    // Stable index order: Lightbulb (1), Effect (2), Preset (3) even before controller replies
    const breatheBefore = restored.getServiceById(hap.Service.Switch, 'WLED-EFFECT-2');
    const solidBefore = restored.getServiceById(hap.Service.Switch, 'WLED-PRESET-1');
    expect(breatheBefore.getCharacteristic(hap.Characteristic.ServiceLabelIndex).value).toBe(2);
    expect(solidBefore.getCharacteristic(hap.Characteristic.ServiceLabelIndex).value).toBe(3);

    // Controller connects and updates FirmwareRevision to '0.15.1' and sends effects/presets
    client.emit('open');
    client.emit('update:state');
    client.emit('update:info');
    client.emit('update:effects');
    client.emit('update:presets');

    // ServiceLabelIndex order did not flip and optionalCharacteristics were never duplicated
    expect(breatheBefore.getCharacteristic(hap.Characteristic.ServiceLabelIndex).value).toBe(2);
    expect(solidBefore.getCharacteristic(hap.Characteristic.ServiceLabelIndex).value).toBe(3);

    const serializedFinal = PlatformAccessoryClass.serialize(restored);
    for (const svc of serializedFinal.services) {
      const configuredNames = svc.optionalCharacteristics.filter(
        (c: any) => c.UUID === hap.Characteristic.ConfiguredName.UUID,
      );
      const labelIndices = svc.optionalCharacteristics.filter(
        (c: any) => c.UUID === hap.Characteristic.ServiceLabelIndex.UUID,
      );
      expect(configuredNames.length).toBeLessThanOrEqual(1);
      expect(labelIndices.length).toBeLessThanOrEqual(1);
    }

    // Second restart preserves valid cached FirmwareRevision '0.15.1' even while offline
    platform.disconnectDevices();
    const restored2 = PlatformAccessoryClass.deserialize(serializedFinal);
    const platform2 = new WledWsHomebridgePlatform(
      log as any,
      {
        name: 'wled-ws',
        logging: false,
        controllers: [
          {
            name: 'WLED TV Bench',
            address: 'wled-8a3ef8.local',
            effects: 'Breathe',
            presets: 'Solid',
          },
        ],
      } as any,
      api as any,
    );
    platform2.configureAccessory(restored2);
    launchCallback!();
    expect(
      restored2
        .getService(hap.Service.AccessoryInformation)
        .getCharacteristic(hap.Characteristic.FirmwareRevision).value,
    ).toBe('0.15.1');

    platform2.disconnectDevices();
  });

  it('splits Lightbulb and effect switches into 2 accessories when separateSwitchAccessory=true and cleans up on disable', async () => {
    // Start with a cached 1-tile accessory that already has 4 effects + ServiceLabel (simulating upgrade from v0.1.0)
    const combined = new PlatformAccessoryClass(
      'WLED TV Bench',
      hap.uuid.generate('wled-8a3ef8.local'),
      hap.Categories.LIGHTBULB,
    );
    combined._associatedPlugin = 'homebridge-wled-ws';
    combined._associatedPlatform = 'wled-ws';
    combined.context = {
      device: {
        name: 'WLED TV Bench',
        address: 'wled-8a3ef8.local',
        effects: 'Breathe,Colorloop,Rainbow,Candle',
        presets: '',
      },
    };
    const origLb = combined.addService(hap.Service.Lightbulb, 'WLED TV Bench');
    origLb.addOptionalCharacteristic(hap.Characteristic.ServiceLabelIndex);
    origLb.setCharacteristic(hap.Characteristic.ServiceLabelIndex, 1);
    const origLabel = combined.addService(hap.Service.ServiceLabel);
    origLabel.setCharacteristic(
      hap.Characteristic.ServiceLabelNamespace,
      hap.Characteristic.ServiceLabelNamespace.ARABIC_NUMERALS,
    );
    const origSwitch = combined.addService(hap.Service.Switch, 'Breathe', 'WLED-EFFECT-2');
    origLb.addLinkedService(origSwitch);

    const serializedCombined = PlatformAccessoryClass.serialize(combined);
    const restoredMain = PlatformAccessoryClass.deserialize(serializedCombined);

    let launchCallback: (() => void) | undefined;
    const registerPlatformAccessories = jest.fn((pluginName: string, platformName: string, accs: any[]) => {
      for (const acc of accs) {
        acc._associatedPlugin = pluginName;
        acc._associatedPlatform = platformName;
      }
    });
    const unregisterPlatformAccessories = jest.fn();
    const api = {
      hap,
      on: jest.fn((event: string, cb: () => void) => {
        if (event === 'didFinishLaunching') {
          launchCallback = cb;
        }
      }),
      updatePlatformAccessories,
      registerPlatformAccessories,
      unregisterPlatformAccessories,
      platformAccessory: PlatformAccessoryClass,
    };

    const platform = new WledWsHomebridgePlatform(
      log as any,
      {
        name: 'wled-ws',
        logging: false,
        controllers: [
          {
            name: 'WLED TV Bench',
            address: 'wled-8a3ef8.local',
            effects: 'Breathe,Colorloop,Rainbow,Candle',
            presets: '',
            turnOffWledWithEffect: false,
            separateSwitchAccessory: true,
          },
        ],
      } as any,
      api as any,
    );

    platform.configureAccessory(restoredMain);
    launchCallback!();

    // Only one WLEDClient created for both accessories
    expect(WLEDClient).toHaveBeenCalledTimes(1);

    // Companion switch accessory registered with Categories.SWITCH
    expect(registerPlatformAccessories).toHaveBeenCalledTimes(1);
    const registeredList = registerPlatformAccessories.mock.calls[0][2];
    expect(registeredList).toHaveLength(1);
    const switchAcc = registeredList[0];
    expect(switchAcc.displayName).toBe('WLED TV Bench Effects');
    expect(switchAcc.UUID).toBe(hap.uuid.generate('wled-8a3ef8.local:switches'));
    expect(switchAcc.category).toBe(hap.Categories.SWITCH);

    // Main Lightbulb accessory stripped of migrated switches, ServiceLabel, and ServiceLabelIndex
    expect(restoredMain.getService(hap.Service.ServiceLabel)).toBeUndefined();
    expect(restoredMain.getServiceById(hap.Service.Switch, 'WLED-EFFECT-2')).toBeUndefined();
    const mainLb = restoredMain.getService(hap.Service.Lightbulb);
    expect(mainLb.testCharacteristic(hap.Characteristic.ServiceLabelIndex)).toBe(false);

    // Connect controller and emit info + effects
    client.emit('open');
    await new Promise<void>(jest.requireActual('node:timers').setImmediate);
    client.emit('update:state');
    client.emit('update:info');
    client.emit('update:effects');

    // Main accessory stays pure: only AccessoryInformation + Lightbulb
    const serializedMain = PlatformAccessoryClass.serialize(restoredMain);
    expect(serializedMain.category).toBe(hap.Categories.LIGHTBULB);
    expect(serializedMain.services.map((s: any) => s.constructorName)).toEqual([
      'AccessoryInformation',
      'Lightbulb',
    ]);

    // Companion accessory has AccessoryInformation + ServiceLabel + 4 effect switches with indices 1..4
    const serializedSwitch = PlatformAccessoryClass.serialize(switchAcc);
    expect(serializedSwitch.category).toBe(hap.Categories.SWITCH);
    expect(serializedSwitch.services.map((s: any) => s.constructorName)).toEqual([
      'AccessoryInformation',
      'ServiceLabel',
      'Switch',
      'Switch',
      'Switch',
      'Switch',
    ]);
    const switchInfo = switchAcc.getService(hap.Service.AccessoryInformation);
    expect(switchInfo.getCharacteristic(hap.Characteristic.Manufacturer).value).toBe('GLEDOPTO');
    expect(switchInfo.getCharacteristic(hap.Characteristic.FirmwareRevision).value).toBe('0.15.1');
    expect(switchInfo.getCharacteristic(hap.Characteristic.SerialNumber).value).toBe('04b2478a3ef8-switches');

    const expectedIndices = [
      ['WLED-EFFECT-2', 'Breathe', 1],
      ['WLED-EFFECT-4', 'Colorloop', 2],
      ['WLED-EFFECT-5', 'Rainbow', 3],
      ['WLED-EFFECT-6', 'Candle', 4],
    ] as const;
    for (const [subtype, name, index] of expectedIndices) {
      const sw = switchAcc.getServiceById(hap.Service.Switch, subtype);
      expect(sw).toBeDefined();
      expect(sw.getCharacteristic(hap.Characteristic.ConfiguredName).value).toBe(name);
      expect(sw.getCharacteristic(hap.Characteristic.ServiceLabelIndex).value).toBe(index);
    }

    // Toggling Candle on the companion accessory controls the single shared WLEDClient across all segments
    const candleOn = switchAcc
      .getServiceById(hap.Service.Switch, 'WLED-EFFECT-6')
      .getCharacteristic(hap.Characteristic.On);
    await candleOn.handleSetRequest(true);
    jest.advanceTimersByTime(0);
    expect(candleOn.value).toBe(true);
    expect(client.updateState).toHaveBeenCalledWith({
      on: true,
      segments: [
        { id: 0, effectId: 6 },
        { id: 1, effectId: 6 },
      ],
    });

    // Disabling separateSwitchAccessory on restart unregisters the companion accessory cleanly
    platform.disconnectDevices();
    unregisterPlatformAccessories.mockClear();
    const restoredMain2 = PlatformAccessoryClass.deserialize(serializedMain);
    const restoredSwitch2 = PlatformAccessoryClass.deserialize(serializedSwitch);
    const platform2 = new WledWsHomebridgePlatform(
      log as any,
      {
        name: 'wled-ws',
        logging: false,
        controllers: [
          {
            name: 'WLED TV Bench',
            address: 'wled-8a3ef8.local',
            effects: 'Breathe,Colorloop,Rainbow,Candle',
            presets: '',
            separateSwitchAccessory: false,
          },
        ],
      } as any,
      api as any,
    );
    platform2.configureAccessory(restoredMain2);
    platform2.configureAccessory(restoredSwitch2);
    launchCallback!();

    expect(unregisterPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-wled-ws',
      'wled-ws',
      [restoredSwitch2],
    );
    platform2.disconnectDevices();
  });
});
