// Test doubles for WLEDClient and the Homebridge objects used by WledWsPlatformAccessory.
// Usage in a test file:
//   jest.mock('wled-client', () => require('./helpers/fakeWled').wledClientModule);

type Handler = (...args: unknown[]) => void;

export class FakeWebsocket {
  handlers: Record<string, Handler[]> = {};
  ping = jest.fn();
  terminate = jest.fn();
  on(event: string, handler: Handler) {
    (this.handlers[event] ||= []).push(handler);
  }
  emit(event: string, ...args: unknown[]) {
    (this.handlers[event] || []).forEach((h) => h(...args));
  }
}

// every WLEDClient created by the accessory, in creation order
export const clients: FakeClient[] = [];

export interface FakeSegment {
  id?: number;
  start?: number;
  stop?: number;
  length?: number;
  colors: number[][];
  cct?: number;
  effectId?: number;
  brightness?: number;
}

export class FakeClient {
  handlers: Record<string, Handler[]> = {};
  WSAPI = { websocket: new FakeWebsocket() };
  init = jest.fn().mockResolvedValue(true);
  disconnect = jest.fn();
  setPreset = jest.fn().mockResolvedValue(undefined);
  setEffect = jest.fn().mockResolvedValue(undefined);
  turnOn = jest.fn().mockResolvedValue(undefined);
  turnOff = jest.fn().mockResolvedValue(undefined);
  setBrightness = jest.fn().mockResolvedValue(undefined);
  setColor = jest.fn().mockResolvedValue(undefined);
  setCCT = jest.fn().mockResolvedValue(undefined);
  updateSegment = jest.fn().mockResolvedValue(undefined);
  updateState = jest.fn().mockResolvedValue(undefined);
  allowLiveData = jest.fn().mockResolvedValue(undefined);
  ignoreLiveData = jest.fn().mockResolvedValue(undefined);
  state: {
    on: boolean;
    liveDataOverride: number;
    brightness: number;
    mainSegmentId?: number;
    segments: FakeSegment[];
    presetId: number | string;
    playlistId: number | string;
  } = {
      on: true,
      liveDataOverride: 1,
      brightness: 128,
      segments: [{ id: 0, colors: [[255, 0, 0]], cct: 127, effectId: 0 }],
      presetId: -1,
      playlistId: -1,
    };
  info = {
    brand: 'WLED',
    product: 'FOSS',
    version: '0.15.0',
    mac: 'aabbccddeeff',
    leds: { lightCapabilities: 1 },
  };
  presets: Record<string, Record<string, unknown>> = {
    '1': { name: 'Preset1', segments: [] },
    '2': { name: 'Preset2', segments: [] },
  };
  effects: string[] = [
    'Solid',
    'Blink',
    'Breathe',
    'Wipe',
    'Wipe Random',
    'Random Colors',
    'Sweep',
    'Dynamic',
    'Colorloop',
    'Rainbow',
    'Candle',
  ];
  constructor() {
    clients.push(this);
  }
  on(event: string, handler: Handler) {
    (this.handlers[event] ||= []).push(handler);
  }
  emit(event: string, ...args: unknown[]) {
    (this.handlers[event] || []).forEach((h) => h(...args));
  }
}

export const wledClientModule = { WLEDClient: jest.fn(() => new FakeClient()) };

export const mockLogger = { info: jest.fn(), error: jest.fn(), debug: jest.fn() };

export class HapStatusError extends Error {}

export const mockPlatform = {
  Service: { Lightbulb: {}, Switch: {}, AccessoryInformation: {}, ServiceLabel: {} },
  Characteristic: {
    Name: 'Name',
    On: 'On',
    Brightness: 'Brightness',
    Hue: 'Hue',
    Saturation: 'Saturation',
    ColorTemperature: 'ColorTemperature',
    Manufacturer: 'Manufacturer',
    Model: 'Model',
    FirmwareRevision: 'FirmwareRevision',
    SerialNumber: 'SerialNumber',
    ConfiguredName: 'ConfiguredName',
    ServiceLabelNamespace: { DOTS: 0, ARABIC_NUMERALS: 1 },
    ServiceLabelIndex: 'ServiceLabelIndex',
  },
  log: mockLogger,
  api: {
    updatePlatformAccessories: jest.fn(),
    hap: {
      Categories: { LIGHTBULB: 5 },
      HapStatusError,
      HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
    },
  },
};

export function createService(subtype?: string) {
  const onCharacteristic = {
    onSet: jest.fn().mockReturnThis(),
    onGet: jest.fn().mockReturnThis(),
    on: jest.fn().mockReturnThis(),
  };
  return {
    subtype,
    characteristic: onCharacteristic,
    getCharacteristic: jest.fn().mockReturnValue(onCharacteristic),
    setCharacteristic: jest.fn().mockReturnThis(),
    setPrimaryService: jest.fn(),
    addLinkedService: jest.fn(),
    updateCharacteristic: jest.fn(),
    removeLinkedService: jest.fn(),
    addOptionalCharacteristic: jest.fn(),
  };
}

export function createAccessory() {
  const mainService = createService();
  const infoService = createService();
  const serviceLabelService = createService();
  const presetServices: Record<string, ReturnType<typeof createService>> = {};
  return {
    mainService,
    infoService,
    serviceLabelService,
    presetServices,
    get services() {
      return [mainService, ...Object.values(presetServices)];
    },
    getService: jest.fn((type) => {
      if (type === mockPlatform.Service.AccessoryInformation) {
        return infoService;
      }
      if (type === mockPlatform.Service.ServiceLabel) {
        return serviceLabelService;
      }
      return mainService;
    }),
    addService: jest.fn((_type, _name, subtype: string) => {
      presetServices[subtype] = createService(subtype);
      return presetServices[subtype];
    }),
    getServiceById: jest.fn((_type, subtype: string) => presetServices[subtype]),
    removeService: jest.fn((service: ReturnType<typeof createService>) => {
      if (service.subtype) {
        delete presetServices[service.subtype];
      }
    }),
    context: {
      device: {
        name: 'TestDevice',
        address: '127.0.0.1',
        showRealTimeModeButton: false,
        presets: 'Preset1,Preset2',
        effects: '',
        turnOffWledWithPreset: false,
        turnOffWledWithEffect: false,
        resetRealTimeModeAfterStream: false,
      },
    },
  };
}

// lets pending promise callbacks (e.g. after await init()) run while fake timers are active
export const flushPromises = () =>
  new Promise(jest.requireActual('timers').setImmediate);
