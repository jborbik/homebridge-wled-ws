jest.mock('wled-client', () => require('./helpers/fakeWled').wledClientModule);

import { WledWsPlatformAccessory } from '../src/WledWsPlatformAccessory';
import {
  clients,
  createAccessory,
  flushPromises,
  mockLogger,
  mockPlatform,
} from './helpers/fakeWled';

describe('WledWsPlatformAccessory preset fixes', () => {
  let accessory: ReturnType<typeof createAccessory>;
  let instance: WledWsPlatformAccessory;

  const service = (id: string) => accessory.presetServices['WLED-PRESET-' + id];
  const setHandler = (id: string) => service(id).characteristic.onSet.mock.calls.at(-1)![0];
  const getHandler = (id: string) => service(id).characteristic.onGet.mock.calls.at(-1)![0];

  const setup = async (presetsConfig: string, turnOffWledWithPreset?: boolean) => {
    accessory.context.device.presets = presetsConfig;
    accessory.context.device.turnOffWledWithPreset = turnOffWledWithPreset as boolean;
    instance = new WledWsPlatformAccessory(
      mockPlatform as any,
      mockLogger as any,
      accessory as any,
      false,
    );
    clients[0].state.segments = [
      { id: 0, start: 0, stop: 14, brightness: 78, colors: [[255, 0, 0]], effectId: 8 },
      { id: 1, start: 14, stop: 54, brightness: 255, colors: [[255, 0, 0]], effectId: 8 },
    ];
    clients[0].emit('open');
    await flushPromises();
  };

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

  it('sends { on: true, presetId: Number(id) } when activating a normal preset even while off', async () => {
    await setup('Preset1');
    clients[0].state.on = false;
    clients[0].state.presetId = 1;
    clients[0].emit('update:state');
    clients[0].emit('update:presets');

    await setHandler('1')(true);

    expect(clients[0].updateState).toHaveBeenCalledWith({ on: true, presetId: 1 });
  });

  it('omits on: true when activating a preset whose definition explicitly has on === false', async () => {
    await setup('AllOff');
    clients[0].presets = {
      '5': { name: 'AllOff', on: false },
    };
    clients[0].emit('update:state');
    clients[0].emit('update:presets');

    // Must not be misclassified as a playlist just because segments is omitted
    expect(instance['presetList'][0].isPlaylist).toBe(false);
    expect(instance['presetList'][0].explicitOff).toBe(true);

    await setHandler('5')(true);

    expect(clients[0].updateState).toHaveBeenCalledWith({ presetId: 5 });
  });

  it('detects playlists strictly via hasOwnProperty("playlist"), not !hasOwnProperty("segments")', async () => {
    await setup('QuickDim,PartyPlaylist');
    clients[0].presets = {
      '4': { name: 'QuickDim', on: true, brightness: 64 },
      '6': { name: 'PartyPlaylist', on: true, playlist: { presets: [1, 2], durations: [50, 50] } },
    };
    clients[0].state.on = true;
    clients[0].state.presetId = 4;
    clients[0].emit('update:state');
    clients[0].emit('update:presets');

    const quickDim = instance['presetList'].find((p) => p.id === '4')!;
    const playlist = instance['presetList'].find((p) => p.id === '6')!;
    expect(quickDim.isPlaylist).toBe(false);
    expect(playlist.isPlaylist).toBe(true);

    // QuickDim tracks state as a normal preset (not stuck false like a playlist)
    await expect(getHandler('4')()).resolves.toBe(true);
    await expect(getHandler('6')()).resolves.toBe(false);
  });

  it('reverts active segments to Solid (fx: 0) when turning off a preset with turnOffWledWithPreset=false (default)', async () => {
    await setup('Preset1', undefined);
    clients[0].state.on = true;
    clients[0].state.presetId = 1;
    clients[0].emit('update:state');
    clients[0].emit('update:presets');

    await setHandler('1')(false);

    expect(clients[0].turnOff).not.toHaveBeenCalled();
    expect(clients[0].updateState).toHaveBeenCalledWith({
      segments: [
        { id: 0, effectId: 0 },
        { id: 1, effectId: 0 },
      ],
    });
  });

  it('powers off WLED when turning off a preset with turnOffWledWithPreset=true', async () => {
    await setup('Preset1', true);
    clients[0].state.on = true;
    clients[0].state.presetId = 1;
    clients[0].emit('update:state');
    clients[0].emit('update:presets');

    await setHandler('1')(false);

    expect(clients[0].turnOff).toHaveBeenCalledTimes(1);
    expect(clients[0].updateState).not.toHaveBeenCalled();
  });
});
