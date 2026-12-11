jest.mock('wled-client', () => require('./helpers/fakeWled').wledClientModule);

import { WledWsPlatformAccessory } from '../src/WledWsPlatformAccessory';
import {
  clients,
  createAccessory,
  createService,
  flushPromises,
  HapStatusError,
  mockLogger,
  mockPlatform,
} from './helpers/fakeWled';

describe('WledWsPlatformAccessory native effect switches', () => {
  let accessory: ReturnType<typeof createAccessory>;
  let instance: WledWsPlatformAccessory;

  const createInstance = async (effects = 'Breathe,Colorloop,Rainbow,Candle', turnOffWledWithEffect = false) => {
    accessory.context.device.presets = '';
    accessory.context.device.effects = effects;
    accessory.context.device.turnOffWledWithEffect = turnOffWledWithEffect;
    instance = new WledWsPlatformAccessory(
      mockPlatform as any,
      mockLogger as any,
      accessory as any,
      false,
    );
    clients[0].state.mainSegmentId = 1;
    clients[0].state.segments = [
      { id: 0, start: 0, stop: 14, brightness: 78, colors: [[255, 136, 122, 0]], effectId: 0 },
      { id: 1, start: 14, stop: 54, brightness: 255, colors: [[255, 136, 122, 0]], effectId: 0 },
      { id: 2, start: 54, stop: 72, brightness: 81, colors: [[255, 136, 122, 0]], effectId: 0 },
      { id: 3, start: 72, stop: 80, brightness: 1, colors: [[255, 136, 122, 0]], effectId: 0 },
    ];
    clients[0].emit('open');
    await flushPromises();
  };

  const effectService = (id: number) => accessory.presetServices['WLED-EFFECT-' + id];
  const getHandler = (id: number) => effectService(id).characteristic.onGet.mock.calls.at(-1)![0];
  const setHandler = (id: number) => effectService(id).characteristic.onSet.mock.calls.at(-1)![0];

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    clients.length = 0;
    accessory = createAccessory();
  });

  afterEach(() => {
    instance.disconnect();
    jest.useRealTimers();
  });

  it('creates effect switches in configured order and logs missing effects', async () => {
    await createInstance('Breathe, Colorloop, UnknownEffect, Rainbow, Candle, Breathe');
    clients[0].emit('update:effects');

    // FakeClient.effects indices: Breathe=2, Colorloop=8, Rainbow=9, Candle=10
    expect(instance['effectList'].map((e) => ({ id: e.id, name: e.name }))).toEqual([
      { id: 2, name: 'Breathe' },
      { id: 8, name: 'Colorloop' },
      { id: 9, name: 'Rainbow' },
      { id: 10, name: 'Candle' },
    ]);
    expect(mockLogger.error).toHaveBeenCalledWith(
      'Configured effect(s) %s not supported by controller %s',
      ['UnknownEffect'],
      'TestDevice',
    );
    expect(mockPlatform.api.updatePlatformAccessories).toHaveBeenCalledWith([accessory]);
  });

  it('supports case-insensitive matching while displaying canonical WLED effect names', async () => {
    await createInstance('breathe,CANDLE');
    clients[0].emit('update:effects');

    expect(instance['effectList'].map((e) => ({ id: e.id, name: e.name }))).toEqual([
      { id: 2, name: 'Breathe' },
      { id: 10, name: 'Candle' },
    ]);
    expect(effectService(2).setCharacteristic).toHaveBeenCalledWith('Name', 'Breathe');
    expect(effectService(10).setCharacteristic).toHaveBeenCalledWith('Name', 'Candle');
  });

  it('activates an effect across all active segments without modifying color or per-segment bri', async () => {
    await createInstance();
    clients[0].state.on = false;
    clients[0].emit('update:state');
    clients[0].emit('update:effects');

    await setHandler(10)(true); // Candle

    expect(clients[0].updateState).toHaveBeenCalledTimes(1);
    const payload = clients[0].updateState.mock.calls[0][0];
    expect(payload).toEqual({
      on: true,
      segments: [
        { id: 0, effectId: 10 },
        { id: 1, effectId: 10 },
        { id: 2, effectId: 10 },
        { id: 3, effectId: 10 },
      ],
    });
    for (const seg of payload.segments) {
      expect(seg).not.toHaveProperty('colors');
      expect(seg).not.toHaveProperty('brightness');
    }
  });

  it('reverts all active segments to Solid (fx: 0) when turning off an effect with turnOffWledWithEffect=false (default)', async () => {
    await createInstance('Breathe,Candle', false);
    clients[0].state.segments[1].effectId = 10;
    clients[0].emit('update:state');
    clients[0].emit('update:effects');

    await setHandler(10)(false);

    expect(clients[0].turnOff).not.toHaveBeenCalled();
    expect(clients[0].updateState).toHaveBeenCalledWith({
      segments: [
        { id: 0, effectId: 0 },
        { id: 1, effectId: 0 },
        { id: 2, effectId: 0 },
        { id: 3, effectId: 0 },
      ],
    });
  });

  it('powers off WLED when turning off an effect with turnOffWledWithEffect=true', async () => {
    await createInstance('Breathe,Candle', true);
    clients[0].state.segments[1].effectId = 10;
    clients[0].emit('update:state');
    clients[0].emit('update:effects');

    await setHandler(10)(false);

    expect(clients[0].turnOff).toHaveBeenCalledTimes(1);
    expect(clients[0].updateState).not.toHaveBeenCalled();
  });

  it('syncs effect switches from Boolean(state.on) && mainSegment.effectId === effect.id', async () => {
    await createInstance();
    // Main segment (id=1) has effectId=8 (Colorloop), segment 0 has effectId=2 (Breathe)
    clients[0].state.on = true;
    clients[0].state.segments[0].effectId = 2;
    clients[0].state.segments[1].effectId = 8;
    clients[0].emit('update:state');
    clients[0].emit('update:effects');

    await expect(getHandler(2)()).resolves.toBe(false);
    await expect(getHandler(8)()).resolves.toBe(true);
    await expect(getHandler(9)()).resolves.toBe(false);
    await expect(getHandler(10)()).resolves.toBe(false);
    expect(effectService(8).updateCharacteristic).toHaveBeenCalledWith('On', true);

    // Turning off power turns off the active effect switch even though mainSegment.effectId stays 8
    clients[0].state.on = false;
    clients[0].emit('update:state');
    await expect(getHandler(8)()).resolves.toBe(false);
    expect(effectService(8).updateCharacteristic).toHaveBeenLastCalledWith('On', false);

    // Turning power back on restores the active effect switch
    clients[0].state.on = true;
    clients[0].emit('update:state');
    await expect(getHandler(8)()).resolves.toBe(true);

    // Switching to Candle turns Colorloop off and Candle on
    clients[0].state.segments[1].effectId = 10;
    clients[0].emit('update:state');
    await expect(getHandler(8)()).resolves.toBe(false);
    await expect(getHandler(10)()).resolves.toBe(true);
  });

  it('rejects cached effect switches before effects load and cleans up when effects config is cleared', async () => {
    const cachedBreathe = accessory.presetServices['WLED-EFFECT-2'] = createService('WLED-EFFECT-2');
    const cachedRainbow = accessory.presetServices['WLED-EFFECT-9'] = createService('WLED-EFFECT-9');
    accessory.context.device.presets = '';
    accessory.context.device.effects = 'Breathe';
    instance = new WledWsPlatformAccessory(
      mockPlatform as any,
      mockLogger as any,
      accessory as any,
      false,
    );

    // Before effects arrive, cached switches reject writes
    const offlineSet = cachedBreathe.characteristic.onSet.mock.calls[0][0];
    const offlineGet = cachedBreathe.characteristic.onGet.mock.calls[0][0];
    expect(() => offlineSet(true)).toThrow(HapStatusError);
    expect(offlineGet()).toBe(false);

    // Once effects arrive, Breathe is kept and unconfigured Rainbow is removed
    clients[0].emit('open');
    await flushPromises();
    clients[0].emit('update:effects');

    expect(accessory.removeService).toHaveBeenCalledWith(cachedRainbow);
    expect(accessory.removeService).not.toHaveBeenCalledWith(cachedBreathe);
    expect(effectService(9)).toBeUndefined();

    // Clearing config removes remaining effect switch
    accessory.context.device.effects = '';
    clients[0].emit('update:effects');
    expect(accessory.removeService).toHaveBeenCalledWith(cachedBreathe);
    expect(instance['effectList']).toEqual([]);
  });

  it('removes all cached effect switches offline when effects config is empty', async () => {
    const cached = accessory.presetServices['WLED-EFFECT-2'] = createService('WLED-EFFECT-2');
    accessory.context.device.presets = '';
    accessory.context.device.effects = '';
    instance = new WledWsPlatformAccessory(
      mockPlatform as any,
      mockLogger as any,
      accessory as any,
      false,
    );

    expect(accessory.removeService).toHaveBeenCalledWith(cached);
    expect(accessory.mainService.removeLinkedService).toHaveBeenCalledWith(cached);
  });

  it('rejects effect writes when disconnected or when transport fails', async () => {
    await createInstance('Breathe');
    clients[0].emit('update:state');
    clients[0].emit('update:effects');

    instance['connectionEstablished'] = false;
    await expect(setHandler(2)(true)).rejects.toBeInstanceOf(HapStatusError);
    expect(clients[0].updateState).not.toHaveBeenCalled();

    instance['connectionEstablished'] = true;
    clients[0].updateState.mockRejectedValueOnce(new Error('network error'));
    await expect(setHandler(2)(true)).rejects.toBeInstanceOf(HapStatusError);
    await expect(getHandler(2)()).resolves.toBe(false);
  });

  it('does not mutate a refreshed effect object when an old write resolves after update:effects', async () => {
    await createInstance('Breathe');
    clients[0].emit('update:state');
    clients[0].emit('update:effects');

    let completeWrite!: () => void;
    clients[0].updateState.mockImplementationOnce(
      () => new Promise<void>((resolve) => { completeWrite = resolve; }),
    );
    const write = setHandler(2)(true);
    const rejected = expect(write).rejects.toBeInstanceOf(HapStatusError);
    clients[0].emit('update:effects');
    completeWrite();
    await rejected;
    await expect(getHandler(2)()).resolves.toBe(false);
  });
});
