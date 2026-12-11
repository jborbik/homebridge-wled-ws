jest.mock('wled-client', () => require('./helpers/fakeWled').wledClientModule);

import { WledWsPlatformAccessory } from '../src/WledWsPlatformAccessory';
import {
  clients,
  createAccessory,
  flushPromises,
  HapStatusError,
  mockLogger,
  mockPlatform,
} from './helpers/fakeWled';

describe('WledWsPlatformAccessory multi-segment, coalescing, and HSV stability', () => {
  let accessory: ReturnType<typeof createAccessory>;
  let instance: WledWsPlatformAccessory;

  const initFourSegments = (lightCapabilities = 3) => {
    clients[0].info.leds.lightCapabilities = lightCapabilities;
    clients[0].state.mainSegmentId = 1;
    clients[0].state.segments = [
      { id: 0, start: 0, stop: 14, brightness: 78, colors: [[255, 0, 0, 0]], cct: 50, effectId: 0 },
      { id: 1, start: 14, stop: 54, brightness: 255, colors: [[0, 255, 0, 0]], cct: 200, effectId: 0 },
      { id: 2, start: 54, stop: 72, brightness: 81, colors: [[0, 0, 255, 0]], cct: 100, effectId: 0 },
      { id: 3, start: 72, stop: 80, brightness: 1, colors: [[255, 255, 0, 0]], cct: 10, effectId: 0 },
    ];
    clients[0].emit('update:state');
    clients[0].emit('update:info');
  };

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    clients.length = 0;
    accessory = createAccessory();
    instance = new WledWsPlatformAccessory(
      mockPlatform as any,
      mockLogger as any,
      accessory as any,
      false,
    );
    clients[0].emit('open');
    await flushPromises();
  });

  afterEach(() => {
    instance.disconnect();
    jest.useRealTimers();
  });

  it('coalesces simultaneous setHue and setSaturation into a single multi-segment setColor call', async () => {
    initFourSegments(3);
    clients[0].setColor.mockClear();

    await Promise.all([instance.setHue(240), instance.setSaturation(50)]);

    // HSV(240°, 50%, 100%) -> RGB(128, 128, 255)
    expect(clients[0].setColor).toHaveBeenCalledTimes(1);
    expect(clients[0].setColor).toHaveBeenCalledWith([128, 128, 255], {
      segmentId: [0, 1, 2, 3],
    });
  });

  it('sends separate updates for sequential color writes after the first batch flushes', async () => {
    initFourSegments(3);
    clients[0].setColor.mockClear();

    await instance.setHue(120);
    await instance.setSaturation(50);

    expect(clients[0].setColor).toHaveBeenCalledTimes(2);
    expect(clients[0].setColor).toHaveBeenNthCalledWith(1, [0, 255, 0], {
      segmentId: [0, 1, 2, 3],
    });
    expect(clients[0].setColor).toHaveBeenNthCalledWith(2, [128, 255, 128], {
      segmentId: [0, 1, 2, 3],
    });
  });

  it('rejects both coalesced callers if the single color write fails', async () => {
    initFourSegments(3);
    clients[0].setColor.mockRejectedValueOnce(new Error('ws down'));

    const results = await Promise.allSettled([
      instance.setHue(180),
      instance.setSaturation(75),
    ]);

    expect(clients[0].setColor).toHaveBeenCalledTimes(1);
    expect(results[0].status).toBe('rejected');
    expect(results[1].status).toBe('rejected');
    expect((results[0] as PromiseRejectedResult).reason).toBeInstanceOf(HapStatusError);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(HapStatusError);
  });

  it('rejects pending coalesced color writes without sending if disconnect() runs before flush', async () => {
    initFourSegments(3);
    clients[0].setColor.mockClear();

    const huePromise = instance.setHue(180);
    const satPromise = instance.setSaturation(75);
    instance.disconnect();

    const results = await Promise.allSettled([huePromise, satPromise]);
    expect(clients[0].setColor).not.toHaveBeenCalled();
    expect(results[0].status).toBe('rejected');
    expect(results[1].status).toBe('rejected');
    expect((results[0] as PromiseRejectedResult).reason).toBeInstanceOf(HapStatusError);
    expect((results[1] as PromiseRejectedResult).reason).toBeInstanceOf(HapStatusError);
  });

  it('filters out inactive segments (stop === 0 or stop <= start) and preserves sparse IDs', async () => {
    clients[0].info.leds.lightCapabilities = 3;
    clients[0].state.segments = [
      { id: 0, start: 0, stop: 10, colors: [[255, 0, 0]], cct: 127 },
      { id: 1, start: 0, stop: 0, colors: [[0, 0, 0]], cct: 127 },
      { id: 2, start: 10, stop: 25, colors: [[255, 0, 0]], cct: 127 },
      { id: 3, start: 25, stop: 25, colors: [[0, 0, 0]], cct: 127 },
      { id: 4, start: 25, stop: 30, length: 0, colors: [[0, 0, 0]], cct: 127 },
    ];
    clients[0].emit('update:state');
    clients[0].emit('update:info');

    await Promise.all([instance.setHue(60), instance.setSaturation(100)]);

    expect(clients[0].setColor).toHaveBeenCalledWith([255, 255, 0], {
      segmentId: [0, 2],
    });
  });

  it('falls back to segment [0] when segments array is empty', async () => {
    clients[0].state.segments = [];
    await Promise.all([instance.setHue(0), instance.setSaturation(100)]);

    expect(clients[0].setColor).toHaveBeenCalledWith([255, 0, 0], {
      segmentId: [0],
    });
  });

  it('updates all active segments jointly on setColorTemperature without modifying per-segment bri', async () => {
    initFourSegments(7); // RGBWCCT
    clients[0].updateState.mockClear();

    await instance.setColorTemperature(250);

    expect(clients[0].updateState).toHaveBeenCalledTimes(1);
    const payload = clients[0].updateState.mock.calls[0][0];
    expect(payload).toEqual({
      segments: [
        { id: 0, colors: [[0, 0, 0, 255]], cct: 177 },
        { id: 1, colors: [[0, 0, 0, 255]], cct: 177 },
        { id: 2, colors: [[0, 0, 0, 255]], cct: 177 },
        { id: 3, colors: [[0, 0, 0, 255]], cct: 177 },
      ],
    });
    for (const seg of payload.segments) {
      expect(seg).not.toHaveProperty('brightness');
      expect(seg).not.toHaveProperty('bri');
    }
  });

  it('reads color and CCT from mainSegmentId and falls back to segment 0 when missing or invalid', async () => {
    initFourSegments(7); // mainSegmentId = 1 -> green [0, 255, 0], cct 200

    await expect(instance.getHue()).resolves.toBe(120);
    await expect(instance.getSaturation()).resolves.toBe(100);
    await expect(instance.getColorTemperature()).resolves.toBe(218); // cctToMired(200)

    // Invalid mainSegmentId falls back to segment 0 -> red [255, 0, 0], cct 50
    clients[0].state.mainSegmentId = 99;
    clients[0].emit('update:state');

    await expect(instance.getHue()).resolves.toBe(0);
    await expect(instance.getSaturation()).resolves.toBe(100);
    await expect(instance.getColorTemperature()).resolves.toBe(429); // cctToMired(50)
  });

  it('avoids HSV rounding jitter when WLED echoes back the quantized RGB color', async () => {
    initFourSegments(3);
    accessory.mainService.updateCharacteristic.mockClear();

    // Hue=123, Sat=45 -> hsvToRgb produces [140, 255, 146]
    // Naive rgbToHsv([140, 255, 146]) would yield Hue=123.1304..., Sat=45.0980...
    await Promise.all([instance.setHue(123), instance.setSaturation(45)]);
    expect(clients[0].setColor).toHaveBeenCalledWith([140, 255, 146], {
      segmentId: [0, 1, 2, 3],
    });

    clients[0].state.segments[1].colors[0] = [140, 255, 146, 0];
    clients[0].emit('update:state');

    await expect(instance.getHue()).resolves.toBe(123);
    await expect(instance.getSaturation()).resolves.toBe(45);
    expect(accessory.mainService.updateCharacteristic).not.toHaveBeenCalledWith('Hue', expect.anything());
    expect(accessory.mainService.updateCharacteristic).not.toHaveBeenCalledWith('Saturation', expect.anything());
  });

  it('avoids severe low-saturation hue drift and achromatic hue clobbering', async () => {
    initFourSegments(3);
    accessory.mainService.updateCharacteristic.mockClear();

    // Hue=10, Sat=1 -> RGB(255, 253, 252). Naive rgbToHsv would jump Hue from 10 to 20.
    await Promise.all([instance.setHue(10), instance.setSaturation(1)]);
    expect(clients[0].setColor).toHaveBeenLastCalledWith([255, 253, 252], {
      segmentId: [0, 1, 2, 3],
    });

    clients[0].state.segments[1].colors[0] = [255, 253, 252, 0];
    clients[0].emit('update:state');

    await expect(instance.getHue()).resolves.toBe(10);
    await expect(instance.getSaturation()).resolves.toBe(1);
    expect(accessory.mainService.updateCharacteristic).not.toHaveBeenCalledWith('Hue', expect.anything());

    // Achromatic white: Hue=180, Sat=0 -> RGB(255, 255, 255)
    await Promise.all([instance.setHue(180), instance.setSaturation(0)]);
    clients[0].state.segments[1].colors[0] = [255, 255, 255, 0];
    clients[0].emit('update:state');

    await expect(instance.getHue()).resolves.toBe(180);
    await expect(instance.getSaturation()).resolves.toBe(0);
    expect(accessory.mainService.updateCharacteristic).not.toHaveBeenCalledWith('Hue', expect.anything());
  });

  it('updates HomeKit with rounded integer HSV on external WLED color changes without re-emitting', async () => {
    initFourSegments(3);
    accessory.mainService.updateCharacteristic.mockClear();

    // External WLED change to [255, 136, 122, 0] -> Hue ~6.32 (6), Sat ~52.16 (52)
    clients[0].state.segments[1].colors[0] = [255, 136, 122, 0];
    clients[0].emit('update:state');

    await expect(instance.getHue()).resolves.toBe(6);
    await expect(instance.getSaturation()).resolves.toBe(52);
    expect(accessory.mainService.updateCharacteristic).toHaveBeenCalledWith('Hue', 6);
    expect(accessory.mainService.updateCharacteristic).toHaveBeenCalledWith('Saturation', 52);

    // Repeated identical state must not trigger redundant HomeKit updates
    accessory.mainService.updateCharacteristic.mockClear();
    clients[0].emit('update:state');
    expect(accessory.mainService.updateCharacteristic).not.toHaveBeenCalledWith('Hue', expect.anything());
    expect(accessory.mainService.updateCharacteristic).not.toHaveBeenCalledWith('Saturation', expect.anything());
  });

  it('does not clobber remembered Hue/Saturation when RGBWCCT switches to pure white [0,0,0,255]', async () => {
    initFourSegments(7);
    await Promise.all([instance.setHue(200), instance.setSaturation(80)]);
    accessory.mainService.updateCharacteristic.mockClear();

    clients[0].state.segments[1].colors[0] = [0, 0, 0, 255];
    clients[0].emit('update:state');

    await expect(instance.getHue()).resolves.toBe(200);
    await expect(instance.getSaturation()).resolves.toBe(80);
    expect(accessory.mainService.updateCharacteristic).not.toHaveBeenCalledWith('Hue', expect.anything());
  });
});
