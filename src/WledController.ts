import { Service } from 'homebridge';

// see config.schema.json
export interface WledController {
  name: string;
  address: string;
  presets?: string;
  effects?: string;
  turnOffWledWithPreset?: boolean;
  turnOffWledWithEffect?: boolean;
  separateSwitchAccessory?: boolean;
  showRealTimeModeButton?: boolean;
  resetRealTimeModeAfterStream?: boolean;
}

export enum LightCapability {
  OnOff = 0,
  RGB = 1,
  White = 2,
  RGBW = 3,
  WCCT = 6,
  RGBWCCT = 7
}

export interface WledControllerPreset {
  id: string;
  name: string;
  on: boolean;
  hapService: Service;
  controller: WledController;
  isPlaylist: boolean;
  explicitOff: boolean;
}

export interface WledControllerEffect {
  id: number;
  name: string;
  on: boolean;
  hapService: Service;
  controller: WledController;
}
