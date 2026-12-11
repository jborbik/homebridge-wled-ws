import {
  Service,
  PlatformAccessory,
  CharacteristicValue,
} from 'homebridge';
import { WledWsHomebridgePlatform } from './WledWsHomebridgePlatform';
import {
  WledController,
  LightCapability,
  WledControllerPreset,
  WledControllerEffect,
} from './WledController';
import { WLEDClient } from 'wled-client';
import { Logger } from 'homebridge';
import { PLUGIN_NAME, PLUGIN_AUTHOR } from './settings';
import { rgbToHsv, hsvToRgb, miredToCct, cctToMired } from './WledUtils';
import Timeout = NodeJS.Timeout;

/**
 * Helper interface for dealing with preset
 */
interface PresetElementDescription {
  id: string;
  name: string;
  isPlaylist: boolean;
  explicitOff: boolean;
}

/**
 * Platform Accessory
 * An instance of this class is created for each accessory your platform registers
 * Each accessory may expose multiple services of different service types.
 */
export class WledWsPlatformAccessory {
  private service: Service;
  private realTimeService?: Service;
  private presetList: WledControllerPreset[] = [];
  private effectList: WledControllerEffect[] = [];
  private stateReceived = false;
  private stateRevision = 0;
  private switchWriteTimers = new Map<Service, Timeout>();
  private pendingColorUpdate: Promise<void> | null = null;
  private wledClient;
  private connectionClosed = false;
  private connectionEstablished = false;
  private reconnectIntervalId: Timeout | null = null;
  private heartbeatIntervalId: Timeout | null = null;
  private pongTimeoutId: Timeout | null = null;
  private reconnectIntervalMillis = 10000;
  private heartbeatIntervalMillis = 30000;
  private pongTimeoutMillis = 10000;
  private heartbeatSupported = true;
  private init = false;
  private colorInitialized = false;
  private colorTemperatureInitialized = false;

  /**
   * Tracks the LED state
   */
  private ledState = {
    On: false,
    Live: false,
    Brightness: 100,
    Hue: 0,
    Saturation: 0,
    Value: 0,
    ColorTemperature: 300,
    LightCapability: LightCapability.OnOff,
  };

  constructor(
    private readonly platform: WledWsHomebridgePlatform,
    private readonly log: Logger,
    private readonly accessory: PlatformAccessory,
    private readonly loggingEnabled: boolean,
    private readonly switchAccessory?: PlatformAccessory,
  ) {
    this.log = log;

    const controller = <WledController>this.accessory.context.device;

    // get the LightBulb service if it exists, otherwise create a new LightBulb service
    // you can create multiple services for each accessory
    this.service =
      this.accessory.getService(this.platform.Service.Lightbulb) ||
      this.accessory.addService(
        this.platform.Service.Lightbulb,
        controller.name,
      );

    // set the service name, this is what is displayed as the default name on the Home app
    // in this example we are using the name we stored in the `accessory.context` in the `discoverDevices` method.
    // in case more services are added, this one will be our primary service
    if (this.service.displayName !== controller.name) {
      this.service.displayName = controller.name;
    }
    this.service.setCharacteristic(
      this.platform.Characteristic.Name,
      controller.name,
    );
    this.ensureConfiguredName(this.service, controller.name);
    this.service.setPrimaryService(true);

    // each service must implement at-minimum the "required characteristics" for the given service type
    // see https://developers.homebridge.io/#/service/Lightbulb

    // register handlers for the On/Off Characteristic
    this.service
      .getCharacteristic(this.platform.Characteristic.On)
      .onSet(this.setOn.bind(this))
      .onGet(this.getOn.bind(this));

    // Set initial accessory information without overwriting valid cached hardware metadata
    this.initAccessoryInfoDefaults(this.accessory);
    if (this.switchAccessory) {
      this.initAccessoryInfoDefaults(this.switchAccessory);
      this.migrateSwitchesOffLightbulbAccessory();
    }

    const switchHost = this.switchHostAccessory;

    // check if real time mode button should be shown
    if (controller.showRealTimeModeButton) {
      // get switch service if it exists, otherwise create a new switch service
      this.realTimeService =
        switchHost.getServiceById(
          this.platform.Service.Switch,
          'WLED-LIVE',
        ) ||
        switchHost.addService(
          this.platform.Service.Switch,
          'Ambilight',
          'WLED-LIVE',
        );

      // name set to ambilight as most people are familiar with this term
      this.realTimeService.setCharacteristic(
        this.platform.Characteristic.Name,
        'Ambilight',
      );
      this.ensureConfiguredName(this.realTimeService, 'Ambilight');

      // register handlers for the On/Off Characteristic
      this.realTimeService
        .getCharacteristic(this.platform.Characteristic.On)
        .onSet(this.liveSetOn.bind(this))
        .onGet(this.liveGetOn.bind(this));

      // link service to main service only when hosted on the same accessory
      if (!this.switchAccessory) {
        this.service.addLinkedService(this.realTimeService);
      }
    } else {
      // remove the switch restored from the cache if the button has been turned off
      const cachedRealTimeService = switchHost.getServiceById(
        this.platform.Service.Switch,
        'WLED-LIVE',
      );
      if (cachedRealTimeService) {
        this.platform.log.debug(
          'Remove cached real time mode switch for controller %s',
          controller.name,
        );
        if (!this.switchAccessory) {
          this.service.removeLinkedService(cachedRealTimeService);
        }
        switchHost.removeService(cachedRealTimeService);
      }
    }

    // Removing all configured presets or effects requires no reply from an online controller.
    if (this.configuredPresetNames().length === 0) {
      this.removeUnusedPresetServices(new Set());
    }
    if (this.configuredEffectNames().length === 0) {
      this.removeUnusedEffectServices(new Set());
    }

    // Cached preset/effect switches get their handlers once the controller sends its lists.
    // Until then reject changes, otherwise HomeKit would accept them without anything happening.
    for (const switchService of switchHost.services) {
      if (switchService.subtype?.startsWith('WLED-PRESET-')) {
        switchService
          .getCharacteristic(this.platform.Characteristic.On)
          .onGet(() => false)
          .onSet(() => this.rejectPresetNotLoaded());
      } else if (switchService.subtype?.startsWith('WLED-EFFECT-')) {
        switchService
          .getCharacteristic(this.platform.Characteristic.On)
          .onGet(() => false)
          .onSet(() => this.rejectEffectNotLoaded());
      }
    }

    this.updateServiceLabels();

    // Connect the controller with Reconnect-Flag set to false
    this.connect(false);
  }

  private get switchHostAccessory(): PlatformAccessory {
    return this.switchAccessory ?? this.accessory;
  }

  private initAccessoryInfoDefaults(targetAccessory: PlatformAccessory) {
    const infoService = targetAccessory.getService(
      this.platform.Service.AccessoryInformation,
    );
    if (!infoService) {
      return;
    }
    this.ensureAccessoryInfoDefault(
      infoService,
      this.platform.Characteristic.Manufacturer,
      PLUGIN_AUTHOR,
      (value) =>
        typeof value === 'string' &&
        value.length > 0 &&
        value !== 'Default-Manufacturer',
    );
    this.ensureAccessoryInfoDefault(
      infoService,
      this.platform.Characteristic.Model,
      PLUGIN_NAME,
      (value) =>
        typeof value === 'string' &&
        value.length > 0 &&
        value !== 'Default-Model',
    );
    this.ensureAccessoryInfoDefault(
      infoService,
      this.platform.Characteristic.FirmwareRevision,
      '0.0.0',
      (value) => typeof value === 'string' && /^\d+\.\d+(?:\.\d+)?/.test(value),
    );
    this.ensureAccessoryInfoDefault(
      infoService,
      this.platform.Characteristic.SerialNumber,
      'not set',
      (value) =>
        typeof value === 'string' &&
        value.length > 0 &&
        value !== 'Default-SerialNumber' &&
        value !== 'not set',
    );
  }

  /**
   * When switches are hosted on a separate companion accessory, strip any migrated switch
   * services and ServiceLabel metadata from the main Lightbulb accessory so Apple Home
   * treats it as a pure single-tile Lightbulb with 1-tap On/Off.
   */
  private migrateSwitchesOffLightbulbAccessory() {
    for (const svc of [...this.accessory.services]) {
      if (
        svc.subtype === 'WLED-LIVE' ||
        svc.subtype?.startsWith('WLED-EFFECT-') ||
        svc.subtype?.startsWith('WLED-PRESET-')
      ) {
        this.service.removeLinkedService(svc);
        this.accessory.removeService(svc);
      }
    }

    const ServiceLabel = this.platform.Service.ServiceLabel;
    if (ServiceLabel) {
      const labelService = this.accessory.getService(ServiceLabel);
      if (labelService) {
        this.accessory.removeService(labelService);
      }
    }

    const ServiceLabelIndex = this.platform.Characteristic.ServiceLabelIndex;
    if (
      ServiceLabelIndex &&
      typeof this.service.testCharacteristic === 'function' &&
      this.service.testCharacteristic(ServiceLabelIndex) &&
      typeof this.service.removeCharacteristic === 'function'
    ) {
      this.service.removeCharacteristic(
        this.service.getCharacteristic(ServiceLabelIndex),
      );
    }
  }

  /**
   * Returns all active segment IDs so color, temperature, and effect updates apply jointly
   * across all segments without touching per-segment brightness.
   */
  private getTargetSegmentIds(): number[] {
    const segments = this.wledClient?.state?.segments;
    if (!Array.isArray(segments) || segments.length === 0) {
      return [0];
    }

    const ids: number[] = [];
    const seen = new Set<number>();
    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx];
      if (!seg) {
        continue;
      }
      if (
        typeof seg.stop === 'number' &&
        (seg.stop === 0 || (typeof seg.start === 'number' && seg.stop <= seg.start))
      ) {
        continue;
      }
      if (typeof seg.length === 'number' && seg.length <= 0) {
        continue;
      }
      const id = typeof seg.id === 'number' ? seg.id : idx;
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return ids.length > 0 ? ids : [0];
  }

  /**
   * Returns the controller's main segment (falling back to segment 0).
   */
  private getMainSegment() {
    const state = this.wledClient?.state;
    const segments = state?.segments;
    if (!Array.isArray(segments) || segments.length === 0) {
      return undefined;
    }

    if (typeof state.mainSegmentId === 'number') {
      const mainById = segments.find((seg) => seg && seg.id === state.mainSegmentId);
      if (mainById) {
        return mainById;
      }
      const mainByIndex = segments[state.mainSegmentId];
      if (mainByIndex && mainByIndex.id === undefined) {
        return mainByIndex;
      }
    }

    return segments.find((seg) => seg && seg.id === 0) ?? segments[0];
  }

  /**
   * Initializes an AccessoryInformation characteristic only when missing or still a placeholder.
   */
  private ensureAccessoryInfoDefault(
    infoService: Service,
    characteristic: Parameters<Service['getCharacteristic']>[0] &
      Parameters<Service['testCharacteristic']>[0],
    defaultValue: string,
    isValidExisting: (value: unknown) => boolean,
  ) {
    const hasCharacteristic = typeof infoService.testCharacteristic === 'function'
      ? infoService.testCharacteristic(characteristic)
      : false;
    if (hasCharacteristic) {
      const existing = infoService.getCharacteristic(characteristic)?.value;
      if (isValidExisting(existing)) {
        return;
      }
    }
    infoService.setCharacteristic(characteristic, defaultValue);
  }

  /**
   * Registers an optional characteristic once to avoid duplicate optionalCharacteristics entries.
   */
  private ensureOptionalCharacteristic(
    service: Service,
    characteristic: Parameters<Service['addOptionalCharacteristic']>[0],
  ) {
    if (typeof service.addOptionalCharacteristic !== 'function') {
      return;
    }
    const uuid = (characteristic as unknown as { UUID?: string }).UUID;
    const existingOptional = (
      service as unknown as { optionalCharacteristics?: Array<{ UUID?: string }> }
    ).optionalCharacteristics;
    if (
      uuid &&
      Array.isArray(existingOptional) &&
      existingOptional.some((item) => item?.UUID === uuid)
    ) {
      return;
    }
    service.addOptionalCharacteristic(characteristic);
  }

  /**
   * Ensures a service has a ConfiguredName characteristic without overwriting a non-empty user name.
   */
  private ensureConfiguredName(service: Service, name: string): boolean {
    const configuredName = this.platform.Characteristic.ConfiguredName;
    if (!configuredName) {
      return false;
    }
    const hasCharacteristic = typeof service.testCharacteristic === 'function'
      ? service.testCharacteristic(configuredName)
      : false;
    if (hasCharacteristic) {
      const existing = service.getCharacteristic(configuredName).value;
      if (typeof existing === 'string' && existing.length > 0) {
        return false;
      }
    } else {
      this.ensureOptionalCharacteristic(service, configuredName);
    }
    service.setCharacteristic(configuredName, name);
    return true;
  }

  /**
   * Ensures a service has the expected ServiceLabelIndex.
   */
  private ensureServiceLabelIndex(service: Service, index: number): boolean {
    const indexCharacteristic = this.platform.Characteristic.ServiceLabelIndex;
    if (!indexCharacteristic) {
      return false;
    }
    const hasCharacteristic = typeof service.testCharacteristic === 'function'
      ? service.testCharacteristic(indexCharacteristic)
      : false;
    if (hasCharacteristic) {
      const existing = service.getCharacteristic(indexCharacteristic).value;
      if (existing === index) {
        return false;
      }
    } else {
      this.ensureOptionalCharacteristic(service, indexCharacteristic);
    }
    service.setCharacteristic(indexCharacteristic, index);
    return true;
  }

  /**
   * Ensures ServiceLabel and unique ServiceLabelIndex values on the accessory hosting switches
   * (either the combined Lightbulb accessory or the separate companion switch accessory).
   */
  private updateServiceLabels(): boolean {
    const ServiceLabel = this.platform.Service.ServiceLabel;
    const ServiceLabelNamespace = this.platform.Characteristic.ServiceLabelNamespace;
    const ServiceLabelIndex = this.platform.Characteristic.ServiceLabelIndex;
    if (!ServiceLabel || !ServiceLabelNamespace || !ServiceLabelIndex) {
      return false;
    }

    const labelHost = this.switchHostAccessory;
    let changed = false;
    let labelService = labelHost.getService(ServiceLabel);
    if (!labelService) {
      labelService = labelHost.addService(ServiceLabel);
      changed = true;
    }

    const namespaceValue = ServiceLabelNamespace.ARABIC_NUMERALS ?? 1;
    const hasNamespace = typeof labelService.testCharacteristic === 'function'
      ? labelService.testCharacteristic(ServiceLabelNamespace)
      : false;
    if (
      !hasNamespace ||
      labelService.getCharacteristic(ServiceLabelNamespace).value !== namespaceValue
    ) {
      labelService.setCharacteristic(ServiceLabelNamespace, namespaceValue);
      changed = true;
    }

    const orderedServices: Service[] = [];
    const seen = new Set<Service>();
    const addUnique = (svc?: Service) => {
      if (svc && !seen.has(svc)) {
        seen.add(svc);
        orderedServices.push(svc);
      }
    };

    if (!this.switchAccessory) {
      addUnique(this.service);
    }
    addUnique(this.realTimeService);
    for (const effect of this.effectList) {
      addUnique(effect.hapService);
    }
    for (const preset of this.presetList) {
      addUnique(preset.hapService);
    }
    for (const svc of labelHost.services) {
      if (svc.subtype === 'WLED-LIVE') {
        addUnique(svc);
      }
    }
    for (const svc of labelHost.services) {
      if (svc.subtype?.startsWith('WLED-EFFECT-')) {
        addUnique(svc);
      }
    }
    for (const svc of labelHost.services) {
      if (svc.subtype?.startsWith('WLED-PRESET-')) {
        addUnique(svc);
      }
    }

    for (let i = 0; i < orderedServices.length && i < 255; i++) {
      if (this.ensureServiceLabelIndex(orderedServices[i], i + 1)) {
        changed = true;
      }
    }

    return changed;
  }

  /**
   * Persists accessory metadata and service changes to Homebridge's accessory cache.
   */
  private persistAccessoryUpdate() {
    if (typeof this.platform.api?.updatePlatformAccessories === 'function') {
      const accessories = this.switchAccessory
        ? [this.accessory, this.switchAccessory]
        : [this.accessory];
      this.platform.api.updatePlatformAccessories(accessories);
    }
  }

  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, turning on a Light bulb.
   */
  async setOn(value: CharacteristicValue) {
    // only proceed if controller is connected
    const controller = <WledController>this.accessory.context.device;
    if (!this.connectionEstablished) {
      this.platform.log.error('No connection to controller %s', controller.name);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    this.ledState.On = value as boolean;

    if (this.loggingEnabled){
      this.platform.log.info(
        'Set controller %s On state to: %s',
        controller.name,
        value ? 'On' : 'Off',
      );
    }
    if (value) {
      await this.sendCommand('turn on', () => this.wledClient.turnOn());
    } else {
      await this.sendCommand('turn off', () => this.wledClient.turnOff());
    }
  }

  /**
   * Handle the "GET" requests from HomeKit
   * These are sent when HomeKit wants to know the current state of the accessory, for example, checking if a Light bulb is on.
   *
   * GET requests should return as fast as possbile. A long delay here will result in
   * HomeKit being unresponsive and a bad user experience in general.
   *
   * If your device takes time to respond you should update the status of your device
   * asynchronously instead using the `updateCharacteristic` method instead.

   * @example
   * this.service.updateCharacteristic(this.platform.Characteristic.On, true)
   */
  async getOn(): Promise<CharacteristicValue> {
    const isOn = this.ledState.On;
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.debug(
      'Get controller %s On state: %s',
      controller.name,
      isOn ? 'On' : 'Off',
    );
    return isOn;
  }

  /**
   * Set if the real time mode is active. This is a separate switch in Homekit to enable/disable
   */
  async liveSetOn(value: CharacteristicValue) {
    // only proceed if controller is connected
    const controller = <WledController>this.accessory.context.device;
    if (!this.connectionEstablished) {
      this.platform.log.error('No connection to controller %s', controller.name);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    this.ledState.Live = value as boolean;

    if (this.loggingEnabled){
      this.platform.log.info(
        'Set controller %s On state to: %s',
        controller.name,
        value ? 'On' : 'Off',
      );
    }

    if (value) {
      await this.sendCommand('allow live data', () => this.wledClient.allowLiveData());
    } else {
      if (this.loggingEnabled){
        this.platform.log.info(
          'Resetting real time mode after stream for controller %s',
          controller.resetRealTimeModeAfterStream ? 'true' : 'false',
        );
      }
      await this.sendCommand('ignore live data', () =>
        this.wledClient.ignoreLiveData(!controller.resetRealTimeModeAfterStream),
      );
    }
  }

  /**
   * Returns the real time mode state to Homekit
   */
  async liveGetOn(): Promise<CharacteristicValue> {
    const isLive = this.ledState.Live;
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.debug(
      'Get controller %s Live state: %s',
      controller.name,
      isLive ? 'On' : 'Off',
    );
    return isLive;
  }

  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, changing the Brightness
   */
  async setBrightness(value: CharacteristicValue) {
    // only proceed if controller is connected
    const controller = <WledController>this.accessory.context.device;
    if (!this.connectionEstablished) {
      this.platform.log.error('No connection to controller %s', controller.name);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    this.ledState.Brightness = value as number;

    if (this.loggingEnabled){
      this.platform.log.info(
        'Set controller %s brightness to: %s',
        controller.name,
        value,
      );
    }
    await this.sendCommand('set brightness', () =>
      this.wledClient.setBrightness(
        Math.round((this.ledState.Brightness * 255) / 100),
      ),
    );
  }

  /**
   * Returns current brightness to Homekit
   */
  async getBrightness(): Promise<CharacteristicValue> {
    const brightness = this.ledState.Brightness;
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.debug(
      'Get controller %s brightness: %s',
      controller.name,
      brightness,
    );
    return brightness;
  }

  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, changing the Hue
   */
  async setHue(value: CharacteristicValue) {
    // only proceed if controller is connected
    const controller = <WledController>this.accessory.context.device;
    if (!this.connectionEstablished) {
      this.platform.log.error('No connection to controller %s', controller.name);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    this.ledState.Hue = value as number;
    this.colorInitialized = true;
    await this.scheduleColorUpdate();
  }

  /**
   * Returns the Hue value to Homekit
   */
  async getHue(): Promise<CharacteristicValue> {
    const hue = this.ledState.Hue;
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.debug('Get controller %s hue: %s', controller.name, hue);
    return hue;
  }

  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, changing the Saturation
   */
  async setSaturation(value: CharacteristicValue) {
    // only proceed if controller is connected
    const controller = <WledController>this.accessory.context.device;
    if (!this.connectionEstablished) {
      this.platform.log.error('No connection to controller %s', controller.name);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    this.ledState.Saturation = value as number;
    this.colorInitialized = true;
    await this.scheduleColorUpdate();
  }

  /**
   * Coalesces simultaneous Hue and Saturation writes from HomeKit into a single WebSocket update
   * across all active segments so intermediate RGB states are not sent.
   */
  private scheduleColorUpdate(): Promise<void> {
    const controller = <WledController>this.accessory.context.device;
    if (!this.pendingColorUpdate) {
      const client = this.wledClient;
      this.pendingColorUpdate = Promise.resolve().then(async () => {
        this.pendingColorUpdate = null;
        if (this.connectionClosed || !this.connectionEstablished || client !== this.wledClient) {
          this.platform.log.error('No connection to controller %s', controller.name);
          throw new this.platform.api.hap.HapStatusError(
            this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
          );
        }

        const { r, g, b } = hsvToRgb(
          this.ledState.Hue / 360,
          this.ledState.Saturation / 100,
          1.0,
        );
        const segmentIds = this.getTargetSegmentIds();

        if (this.loggingEnabled) {
          this.platform.log.info(
            `Set controller %s color to Hue=%s Saturation=%s (RGB: ${r},${g},${b})`,
            controller.name,
            this.ledState.Hue,
            this.ledState.Saturation,
          );
        }

        await this.sendCommand('set color', () =>
          client.setColor([r, g, b], { segmentId: segmentIds }),
        );
      });
    }

    return this.pendingColorUpdate;
  }

  /**
   * Returns the saturation value to Homekit
   */
  async getSaturation(): Promise<CharacteristicValue> {
    const saturation = this.ledState.Saturation;
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.debug(
      'Get controller %s saturation: %s',
      controller.name,
      saturation,
    );
    return saturation;
  }
    
  /**
   * Handle "SET" requests from HomeKit
   * These are sent when the user changes the state of an accessory, for example, changing the Color Temperature
   */
  async setColorTemperature(mired: CharacteristicValue) {
    // only proceed if controller is connected
    const controller = <WledController>this.accessory.context.device;
    if (!this.connectionEstablished) {
      this.platform.log.error('No connection to controller %s', controller.name);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    const miredValue = mired as number;
    const cct = miredToCct(miredValue);
    this.ledState.ColorTemperature = miredValue;
    const segmentIds = this.getTargetSegmentIds();

    if (this.loggingEnabled) {
      this.platform.log.info(`Set controller %s temperature to: %s `, controller.name, cct);
    }
    await this.sendCommand('set color temperature', () =>
      this.wledClient.updateState({
        segments: segmentIds.map((id) => ({
          id,
          colors: [[0, 0, 0, 255]],
          cct,
        })),
      }),
    );
  }
    
  /**
   * Returns the temperature value to Homekit
   */
  async getColorTemperature() {
    const temperature = this.ledState.ColorTemperature;
    const controller = this.accessory.context.device;
    this.platform.log.debug('Get controller %s temperature: %s', controller.name, temperature);
    return temperature;
  }

  /**
   * Sets the preset state from Homekit
   */
  async setPreset(preset: WledControllerPreset, value: CharacteristicValue) {
    // only proceed if controller is connected
    const controller = <WledController>this.accessory.context.device;
    if (!this.connectionEstablished) {
      this.platform.log.error('No connection to controller %s', controller.name);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    if (!this.presetList.includes(preset)) {
      this.rejectPresetNotLoaded();
    }

    if (this.loggingEnabled) {
      this.platform.log.info(
        'Set On state for %s %s (%s) of controller %s to: %s',
        preset.isPlaylist ? 'playlist' : 'preset',
        preset.id,
        preset.name,
        preset.controller.name,
        value ? 'On' : 'Off',
      );
    }

    // Await transport errors so Homebridge can reject the write without an unhandled rejection.
    const client = this.wledClient;
    const stateRevision = this.stateRevision;
    const parsedPresetId = Number(preset.id);
    const resolvedPresetId = Number.isNaN(parsedPresetId) ? preset.id : parsedPresetId;
    try {
      if (value) {
        if (preset.explicitOff) {
          await client.updateState({ presetId: resolvedPresetId });
        } else {
          await client.updateState({ on: true, presetId: resolvedPresetId });
        }
      } else if (!preset.isPlaylist) {
        if (controller.turnOffWledWithPreset) {
          await client.turnOff();
        } else {
          const segmentIds = this.getTargetSegmentIds();
          await client.updateState({
            segments: segmentIds.map((id) => ({ id, effectId: 0 })),
          });
        }
      }
    } catch (error) {
      this.platform.log.error('Error setting preset %s of controller %s: %s', preset.name, controller.name, error);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    // A refresh or reconnect may have replaced the callback's preset while the write was pending.
    if (client !== this.wledClient || !this.presetList.includes(preset)) {
      this.rejectPresetNotLoaded();
    }

    if (preset.isPlaylist) {
      preset.on = false;
    } else if (this.stateRevision === stateRevision) {
      // Optimistically acknowledge the write only if no newer controller state has arrived.
      preset.on = Boolean(value);
    }

    const service = preset.hapService;
    this.scheduleSwitchReconcile(service, client, () => {
      const currentPreset = this.presetList.find((item) => item.hapService === service);
      return currentPreset ? currentPreset.on : undefined;
    });
  }

  /**
   * Sets an effect switch state from HomeKit across all active segments without modifying color
   * or per-segment brightness.
   */
  async setEffect(effect: WledControllerEffect, value: CharacteristicValue) {
    const controller = <WledController>this.accessory.context.device;
    if (!this.connectionEstablished) {
      this.platform.log.error('No connection to controller %s', controller.name);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    if (!this.effectList.includes(effect)) {
      this.rejectEffectNotLoaded();
    }

    const turnOn = Boolean(value);
    if (this.loggingEnabled) {
      this.platform.log.info(
        'Set On state for effect %s (%s) of controller %s to: %s',
        effect.id,
        effect.name,
        effect.controller.name,
        turnOn ? 'On' : 'Off',
      );
    }

    const client = this.wledClient;
    const stateRevision = this.stateRevision;
    const segmentIds = this.getTargetSegmentIds();

    try {
      if (turnOn) {
        await client.updateState({
          on: true,
          segments: segmentIds.map((id) => ({ id, effectId: effect.id })),
        });
      } else if (controller.turnOffWledWithEffect) {
        await client.turnOff();
      } else {
        await client.updateState({
          segments: segmentIds.map((id) => ({ id, effectId: 0 })),
        });
      }
    } catch (error) {
      this.platform.log.error('Error setting effect %s of controller %s: %s', effect.name, controller.name, error);
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }

    // A refresh or reconnect may have replaced the callback's effect while the write was pending.
    if (client !== this.wledClient || !this.effectList.includes(effect)) {
      this.rejectEffectNotLoaded();
    }

    if (this.stateRevision === stateRevision) {
      if (!turnOn && !controller.turnOffWledWithEffect && effect.id === 0) {
        effect.on = Boolean(this.wledClient.state?.on);
      } else {
        effect.on = turnOn;
      }
    }

    const service = effect.hapService;
    this.scheduleSwitchReconcile(service, client, () => {
      const currentEffect = this.effectList.find((item) => item.hapService === service);
      return currentEffect ? currentEffect.on : undefined;
    });
  }

  /**
   * Returns the effect state to Homekit
   */
  async getEffect(effect: WledControllerEffect): Promise<CharacteristicValue> {
    this.platform.log.debug(
      'Get On state for effect %s (%s) of controller %s: %s',
      effect.id,
      effect.name,
      effect.controller.name,
      effect.on ? 'On' : 'Off',
    );
    return this.effectList.includes(effect) && effect.on;
  }

  /**
   * Rejects a change of a cached effect switch whose effects have not been received yet
   */
  rejectEffectNotLoaded(): never {
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.error(
      'Effects of controller %s not loaded yet',
      controller.name,
    );
    throw new this.platform.api.hap.HapStatusError(
      this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
  }

  private scheduleSwitchReconcile(
    service: Service,
    client: unknown,
    resolveCurrentOn: () => boolean | undefined,
  ) {
    const previousTimer = this.switchWriteTimers.get(service);
    if (previousTimer !== undefined) {
      clearTimeout(previousTimer);
    }
    // HAP writes the requested value after onSet resolves. Reconcile it afterwards with a
    // response received during the write, or reset momentary switches.
    const timer = setTimeout(() => {
      this.switchWriteTimers.delete(service);
      if (!this.connectionClosed && client === this.wledClient) {
        const currentOn = resolveCurrentOn();
        if (currentOn !== undefined) {
          service.updateCharacteristic(this.platform.Characteristic.On, currentOn);
        }
      }
    }, 0);
    this.switchWriteTimers.set(service, timer);
  }

  /**
   * Sends a command to the controller. WLEDClient falls back to HTTP if the websocket send fails
   * and rejects if that fails as well - report this to Homekit instead of leaving the rejection unhandled
   */
  async sendCommand(description: string, command: () => Promise<unknown>) {
    const controller = <WledController>this.accessory.context.device;
    try {
      await command();
    } catch (error) {
      this.platform.log.error(
        'Failed to %s on controller %s: %s',
        description,
        controller.name,
        error instanceof Error ? error.message : error,
      );
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
  }

  /**
   * Rejects a change of a cached preset switch whose preset has not been received from the controller yet
   */
  rejectPresetNotLoaded(): never {
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.error(
      'Presets of controller %s not loaded yet',
      controller.name,
    );
    throw new this.platform.api.hap.HapStatusError(
      this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
  }

  /**
   * Returns the preset state to Homekit
   */
  async getPreset(preset: WledControllerPreset): Promise<CharacteristicValue> {
    this.platform.log.debug(
      'Get On state for %s %s (%s) of controller %s: %s',
      preset.isPlaylist ? 'playlist' : 'preset',
      preset.id,
      preset.name,
      preset.controller.name,
      preset.on ? 'On' : 'Off',
    );
    return this.presetList.includes(preset) && preset.on;
  }

  /**
   * Connect the controller and bind the callback handlers for
   * state, info, effects, palettes, presets, deviceOptions, lightCapabilities, config
   */
  async connect(isReconnect: boolean): Promise<boolean> {
    this.connectionClosed = false;
    this.connectionEstablished = false;
    this.stateReceived = false;
    this.pendingColorUpdate = null;
    this.clearPendingSwitchWrites();

    const controller = <WledController>this.accessory.context.device;
    this.platform.log.info(
      `${isReconnect ? 'Reconnecting' : 'Connecting'} to controller %s at address %s`,
      controller.name,
      controller.address,
    );

    // drop a previous client (if any) so its socket can't linger or report stale events
    this.terminateWebsocket();

    //this.wledClient = new WLEDClient(controller.address);
    const client = new WLEDClient({
      host: controller.address,
      websocket: {
        reconnect: false, // we have our own reconnect logic, turn off WLEDClient reconnect
      },
      immediate: true,
      secure: false,
      init: {
        presets: true,
        config: true,
      },
    });
    this.wledClient = client;

    // events of a client that has been replaced by a reconnect must not touch the current state
    const isCurrent = () => client === this.wledClient;

    client.on('open', () => {
      if (isCurrent()) {
        this.onConnected();
      }
    });

    client.on('close', () => {
      if (isCurrent()) {
        this.clearHeartbeat();
        this.onDisconnected();
      }
    });

    // update accessory state
    client.on('update:state', () => {
      if (isCurrent()) {
        this.resetHeartbeatInterval();
        this.onStateReceived();
      }
    });

    client.on('update:presets', () => {
      if (isCurrent()) {
        this.resetHeartbeatInterval();
        this.onPresetsReceived();
      }
    });

    client.on('update:effects', () => {
      if (isCurrent()) {
        this.resetHeartbeatInterval();
        this.onEffectsReceived();
      }
    });

    client.on('update:config', () => {
      if (isCurrent()) {
        this.resetHeartbeatInterval();
        this.onConfigReceived();
      }
    });

    client.on('update:info', () => {
      if (isCurrent()) {
        this.resetHeartbeatInterval();
        this.onInfoReceived();
      }
    });

    client.on('error', (error) => {
      if (isCurrent()) {
        this.clearHeartbeat();
        this.onError(error);
      }
    });

    try {
      await client.init();
    } catch {
      this.platform.log.error(
        'Error connecting controller %s at address %s',
        controller.name,
        controller.address,
      );
    }

    // WLEDClient only reports an error if both HTTP and websocket failed. If just the websocket
    // could not be opened, no event is emitted at all - make sure a reconnect is scheduled anyway
    if (isCurrent() && !this.connectionEstablished && !this.connectionClosed) {
      this.platform.log.error(
        'Websocket connection to controller %s at address %s could not be established',
        controller.name,
        controller.address,
      );
      this.scheduleReconnect();
    }
    return true;
  }

  /**
   * Disconnects the controller. This happens on shutdown of the plugin only
   */
  disconnect() {
    this.clearPendingSwitchWrites();
    this.pendingColorUpdate = null;
    if (!this.connectionClosed) {
      const controller = <WledController>this.accessory.context.device;
      this.platform.log.info('Disconnecting controller %s', controller.name);

      if (this.reconnectIntervalId !== null) {
        clearTimeout(this.reconnectIntervalId);
        this.reconnectIntervalId = null;
      }

      this.clearHeartbeat();
      this.connectionClosed = true;
      this.connectionEstablished = false;
      this.wledClient.disconnect();
    }
  }

  /**
   * Close the current websocket immediately. A regular close() waits for the closing
   * handshake, which never completes on a dead connection.
   */
  terminateWebsocket() {
    if (!this.wledClient) {
      return;
    }

    const controller = <WledController>this.accessory.context.device;
    try {
      const websocket = this.wledClient.WSAPI?.websocket;
      if (websocket && typeof websocket.terminate === 'function') {
        websocket.terminate();
      } else {
        this.wledClient.disconnect();
      }
    } catch (error) {
      this.platform.log.error(
        'Error disconnecting stale websocket for controller %s: %s',
        controller.name,
        error instanceof Error ? error.message : error,
      );
    }
  }

  /**
   * Callback: each time controller's state changes this function is called. State changes can
   * triggered by user interaction or other clients
   */
  onStateReceived() {
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.debug(
      `Received controller %s state update ${JSON.stringify(this.wledClient.state)}`,
      controller.name,
    );

    if (this.ledState.On !== this.wledClient.state.on) {
      this.ledState.On = this.wledClient.state.on;

      if (this.loggingEnabled){
        this.platform.log.info(
          'Controller %s updated current On state to: %s',
          controller.name,
          this.ledState.On,
        );
      }

      this.service.updateCharacteristic(
        this.platform.Characteristic.On,
        this.ledState.On,
      );
    }

    // liveDataOverride === 0 means live mode is active
    if (this.ledState.Live !== (this.wledClient.state.liveDataOverride === 0)) {
      this.ledState.Live = this.wledClient.state.liveDataOverride === 0;

      if (this.loggingEnabled){
        this.platform.log.info(
          'Controller %s updated current Live state to: %s',
          controller.name,
          this.ledState.Live,
        );
      }

      if (this.realTimeService) {
        this.realTimeService.updateCharacteristic(
          this.platform.Characteristic.On,
          this.ledState.Live,
        );
      }
    }

    if (this.ledState.LightCapability !== LightCapability.OnOff) {
      const brightness = Math.round(
        (this.wledClient.state.brightness * 100) / 255,
      );
      if (this.ledState.Brightness !== brightness) {
        this.ledState.Brightness = brightness;

        if (this.loggingEnabled){
          this.platform.log.info(
            'Controller %s updated current brightness to: %s',
            controller.name,
            this.ledState.Brightness,
          );
        }
      
        this.service.updateCharacteristic(
          this.platform.Characteristic.Brightness,
          this.ledState.Brightness,
        );
      }
    }

    // update current color settings (if changed outside Homekit)
    if (
      !this.pendingColorUpdate &&
      (this.ledState.LightCapability === LightCapability.RGB ||
        this.ledState.LightCapability === LightCapability.RGBW ||
        this.ledState.LightCapability === LightCapability.RGBWCCT)
    ) {
      const mainSeg = this.getMainSegment();
      const val = mainSeg?.colors?.[0];
      if (val && val.length >= 3) {
        const { h, s, v } = rgbToHsv(val[0], val[1], val[2]);
        const currentRgb = hsvToRgb(
          this.ledState.Hue / 360,
          this.ledState.Saturation / 100,
          v,
        );
        const matchesCurrentRgb =
          this.colorInitialized &&
          currentRgb.r === val[0] &&
          currentRgb.g === val[1] &&
          currentRgb.b === val[2];

        const roundedHue = Math.round(h * 360) % 360;
        const roundedSat = Math.round(s * 100);
        const roundedVal = Math.round(v * 100);

        if (
          !this.colorInitialized ||
          (!matchesCurrentRgb &&
            (this.ledState.Hue !== roundedHue ||
              this.ledState.Saturation !== roundedSat))
        ) {
          this.platform.log.debug(
            'Controller %s updated current color to: RGB %s:%s:%s -> HSV %s:%s:%s',
            controller.name,
            val[0],
            val[1],
            val[2],
            roundedHue,
            roundedSat,
            roundedVal,
          );

          // store new values and update Homekit
          this.ledState.Hue = roundedHue;
          this.ledState.Saturation = roundedSat;
          this.ledState.Value = roundedVal;
          this.service.updateCharacteristic(
            this.platform.Characteristic.Hue,
            this.ledState.Hue,
          );
          this.service.updateCharacteristic(
            this.platform.Characteristic.Saturation,
            this.ledState.Saturation,
          );
          this.colorInitialized = true;
        } else if (this.ledState.Value !== roundedVal) {
          this.ledState.Value = roundedVal;
        }
      }
    }
    
    // update current color settings (if changed outside Homekit)
    if (
      this.ledState.LightCapability === LightCapability.WCCT ||
      this.ledState.LightCapability === LightCapability.RGBWCCT
    ) {
      const cctSeg = this.getMainSegment();
      const val = cctSeg?.cct;
      if (val !== undefined) {
        const mired = cctToMired(val);

        // The default value has not necessarily been synchronized to a restored HomeKit service.
        if (!this.colorTemperatureInitialized || this.ledState.ColorTemperature !== mired) {
          this.ledState.ColorTemperature = mired;

          if (this.loggingEnabled) {
            this.platform.log.info('Controller %s updated current color temperature to: %s', controller.name, val);
          }

          this.service.updateCharacteristic(this.platform.Characteristic.ColorTemperature, this.ledState.ColorTemperature);
          this.colorTemperatureInitialized = true;
        }
      }
    }
      
    this.stateReceived = true;
    this.stateRevision++;
    this.synchronizePresetSwitches();
    this.synchronizeEffectSwitches();
  }

  /** Keep switch values derived from the current client's state, independent of event order. */
  private synchronizePresetSwitches(force = false) {
    const state = this.wledClient.state;
    for (const preset of this.presetList) {
      const on = this.stateReceived && Boolean(state.on) &&
        !preset.isPlaylist && preset.id === String(state.presetId);
      if (force || preset.on !== on) {
        preset.on = on;
        preset.hapService.updateCharacteristic(this.platform.Characteristic.On, on);
      }
    }
  }

  /** Keep effect switch values synced from controller power state and main segment effectId. */
  private synchronizeEffectSwitches(force = false) {
    const state = this.wledClient.state;
    const mainSegment = this.getMainSegment();
    const activeEffectId = mainSegment?.effectId;
    for (const effect of this.effectList) {
      const on = this.stateReceived && Boolean(state?.on) && activeEffectId === effect.id;
      if (force || effect.on !== on) {
        effect.on = on;
        effect.hapService.updateCharacteristic(this.platform.Characteristic.On, on);
      }
    }
  }

  private configuredPresetNames(): string[] {
    const controller = <WledController>this.accessory.context.device;
    return Array.from(
      new Set(
        (controller.presets || '').split(',').map((name) => name.trim()).filter(Boolean),
      ),
    );
  }

  private configuredEffectNames(): string[] {
    const controller = <WledController>this.accessory.context.device;
    return Array.from(
      new Set(
        (controller.effects || '').split(',').map((name) => name.trim()).filter(Boolean),
      ),
    );
  }

  private clearPendingSwitchWrites() {
    for (const timer of this.switchWriteTimers.values()) {
      clearTimeout(timer);
    }
    this.switchWriteTimers.clear();
  }

  private removeUnusedPresetServices(keptIds: Set<string>): boolean {
    const controller = <WledController>this.accessory.context.device;
    const switchHost = this.switchHostAccessory;
    let removed = false;
    for (const service of [...switchHost.services]) {
      const prefix = 'WLED-PRESET-';
      if (service.subtype?.startsWith(prefix) && !keptIds.has(service.subtype.slice(prefix.length))) {
        this.platform.log.debug('Remove cached preset switch %s for controller %s', service.subtype, controller.name);
        if (!this.switchAccessory) {
          this.service.removeLinkedService(service);
        }
        switchHost.removeService(service);
        removed = true;
      }
    }
    return removed;
  }

  private removeUnusedEffectServices(keptIds: Set<string>): boolean {
    const controller = <WledController>this.accessory.context.device;
    const switchHost = this.switchHostAccessory;
    let removed = false;
    for (const service of [...switchHost.services]) {
      const prefix = 'WLED-EFFECT-';
      if (service.subtype?.startsWith(prefix) && !keptIds.has(service.subtype.slice(prefix.length))) {
        this.platform.log.debug('Remove cached effect switch %s for controller %s', service.subtype, controller.name);
        if (!this.switchAccessory) {
          this.service.removeLinkedService(service);
        }
        switchHost.removeService(service);
        removed = true;
      }
    }
    return removed;
  }

  /**
   * Callback: each time controller's presets changes this function is called. Preset changes can
   * triggered by user interaction or other clients. This function checks, if the configured presets
   * are available on the controller. If not, a error message is logged to the console
   */
  onPresetsReceived() {
    const controller = <WledController>this.accessory.context.device;

    if (this.loggingEnabled) {
      this.platform.log.debug(
        `Received presets for controller %s ${JSON.stringify(this.wledClient.presets)}`,
        controller.name,
      );
    }

    // presets configured by the user that are available on the controller. Stays empty if no presets
    // are configured, so all cached preset switches are removed below
    const existingPresets: PresetElementDescription[] = [];

    const nextPresetList: WledControllerPreset[] = [];
    const configuredPresets = this.configuredPresetNames();
    let servicesChanged = false;

    // Rebuild the list rather than retaining callbacks and values from an earlier response.
    if (configuredPresets.length > 0) {
      const presetElementList: PresetElementDescription[] = [];
      const presets = this.wledClient.presets || {};
      for (const key of Object.keys(presets)) {
        if (Object.prototype.hasOwnProperty.call(presets, key)) {
          const presetData = presets[key];
          if (
            presetData &&
            Object.prototype.hasOwnProperty.call(presetData, 'name')
          ) {
            const isPlaylist =
              Object.prototype.hasOwnProperty.call(presetData, 'playlist') &&
              Boolean(presetData.playlist);
            const explicitOff = presetData.on === false;
            presetElementList.push({
              id: key,
              name: presetData.name,
              isPlaylist,
              explicitOff,
            });
            this.platform.log.debug(
              'Got %s %s from controller %s',
              isPlaylist ? 'playlist' : 'preset',
              presetData.name,
              controller.name,
            );
          }
        }
      }

      const missingPresets: string[] = [];
      const keptPresetIds = new Set<string>();
      for (const configuredName of configuredPresets) {
        const matched = presetElementList.filter((obj) => obj.name === configuredName);
        if (matched.length === 0) {
          missingPresets.push(configuredName);
          continue;
        }
        for (const match of matched) {
          if (!keptPresetIds.has(match.id)) {
            keptPresetIds.add(match.id);
            existingPresets.push(match);
          }
        }
      }

      if (missingPresets.length > 0) {
        this.platform.log.error(
          'Configured preset(s) %s not supported by controller %s',
          missingPresets,
          controller.name,
        );
      }

      const switchHost = this.switchHostAccessory;
      for (const preset of existingPresets) {
        // add a switch for each preset in Homekit
        let presetSwitchService = switchHost.getServiceById(
          this.platform.Service.Switch,
          'WLED-PRESET-' + preset.id,
        );
        if (presetSwitchService === undefined) {
          presetSwitchService = switchHost.addService(
            this.platform.Service.Switch,
            preset.name,
            'WLED-PRESET-' + preset.id,
          );
          if (!this.switchAccessory) {
            this.service.addLinkedService(presetSwitchService);
          }
          servicesChanged = true;
        }
        presetSwitchService.setCharacteristic(
          this.platform.Characteristic.Name,
          preset.name,
        );
        if (this.ensureConfiguredName(presetSwitchService, preset.name)) {
          servicesChanged = true;
        }

        // create a preset object for the callback handler
        const wledControllerPreset: WledControllerPreset = {
          name: preset.name,
          id: preset.id,
          on: false,
          hapService: presetSwitchService,
          controller: controller,
          isPlaylist: preset.isPlaylist,
          explicitOff: preset.explicitOff,
        };

        presetSwitchService
          .getCharacteristic(this.platform.Characteristic.On)
          .onGet(() => this.getPreset(wledControllerPreset))
          .onSet((value) => this.setPreset(wledControllerPreset, value));

        // store them for later usage
        nextPresetList.push(wledControllerPreset);
        this.platform.log.debug(
          'Added %s switch %s (id:%s) for controller %s',
          preset.isPlaylist ? 'playlist' : 'preset',
          preset.name,
          preset.id,
          controller.name,
        );
      }
    }

    this.presetList = nextPresetList;
    if (this.removeUnusedPresetServices(new Set(existingPresets.map((preset) => preset.id)))) {
      servicesChanged = true;
    }
    if (this.updateServiceLabels()) {
      servicesChanged = true;
    }
    if (servicesChanged) {
      this.persistAccessoryUpdate();
    }
    this.synchronizePresetSwitches(true);
  }

  /**
   * Callback: each time controller's effects list is received this function creates or cleans up
   * HomeKit switches for the configured effect names.
   */
  onEffectsReceived() {
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.debug(
      `Received effects for controller %s ${JSON.stringify(this.wledClient.effects)}`,
      controller.name,
    );

    const configuredEffects = this.configuredEffectNames();
    const nextEffectList: WledControllerEffect[] = [];
    const keptIds = new Set<string>();
    let servicesChanged = false;

    if (configuredEffects.length > 0) {
      const controllerEffects = Array.isArray(this.wledClient.effects)
        ? this.wledClient.effects
        : [];
      const missingEffects: string[] = [];

      for (const configuredName of configuredEffects) {
        let effectId = controllerEffects.indexOf(configuredName);
        if (effectId === -1) {
          effectId = controllerEffects.findIndex(
            (name) =>
              typeof name === 'string' &&
              name.toLowerCase() === configuredName.toLowerCase(),
          );
        }

        if (effectId === -1) {
          missingEffects.push(configuredName);
          continue;
        }

        const idKey = String(effectId);
        if (keptIds.has(idKey)) {
          continue;
        }
        keptIds.add(idKey);

        const effectName = controllerEffects[effectId];
        const subtype = 'WLED-EFFECT-' + effectId;
        const switchHost = this.switchHostAccessory;
        let effectSwitchService = switchHost.getServiceById(
          this.platform.Service.Switch,
          subtype,
        );
        if (effectSwitchService === undefined) {
          effectSwitchService = switchHost.addService(
            this.platform.Service.Switch,
            effectName,
            subtype,
          );
          if (!this.switchAccessory) {
            this.service.addLinkedService(effectSwitchService);
          }
          servicesChanged = true;
        }
        effectSwitchService.setCharacteristic(
          this.platform.Characteristic.Name,
          effectName,
        );
        if (this.ensureConfiguredName(effectSwitchService, effectName)) {
          servicesChanged = true;
        }

        const wledControllerEffect: WledControllerEffect = {
          id: effectId,
          name: effectName,
          on: false,
          hapService: effectSwitchService,
          controller,
        };

        effectSwitchService
          .getCharacteristic(this.platform.Characteristic.On)
          .onGet(() => this.getEffect(wledControllerEffect))
          .onSet((value) => this.setEffect(wledControllerEffect, value));

        nextEffectList.push(wledControllerEffect);
        this.platform.log.debug(
          'Added effect switch %s (id:%s) for controller %s',
          effectName,
          effectId,
          controller.name,
        );
      }

      if (missingEffects.length > 0) {
        this.platform.log.error(
          'Configured effect(s) %s not supported by controller %s',
          missingEffects,
          controller.name,
        );
      }
    }

    this.effectList = nextEffectList;
    if (this.removeUnusedEffectServices(keptIds)) {
      servicesChanged = true;
    }
    if (this.updateServiceLabels()) {
      servicesChanged = true;
    }
    if (servicesChanged) {
      this.persistAccessoryUpdate();
    }
    this.synchronizeEffectSwitches(true);
  }

  /**
   * Callback: each time controller's config changes this function is called. Config changes can
   * triggered by user interaction or other clients
   */
  onConfigReceived() {
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.debug(
      `Received config for controller %s ${JSON.stringify(this.wledClient.config)}`,
      controller.name,
    );
  }

  /**
   * Callback: each time controller's info changes this function is called. State info can
   * triggered by user interaction or other clients
   */
  onInfoReceived() {
    const controller = <WledController>this.accessory.context.device;

    if (this.loggingEnabled){
      this.platform.log.info(
        `Received ${!this.init ? 'initial ' : ''}info for controller %s`,
        controller.name,
      );
    }
  

    // initialize accessory information only once at startup
    if (!this.init) {
      this.updateAccessoryInformation();
      this.init = true;

      // WLEDClient emits the initial state before the info. Brightness and colors of that state
      // were skipped as the light capabilities were unknown - apply them now
      this.onStateReceived();
    }
  }

  /**
   * Refresh presets to update preset information. This is done, when the controller is turned off
   * to avoid too much cpu load on the controller when the lights or effetcs are on. Presets can be
   * configured by the user or an API anytime - so we need to update this information regularly.
   */
  refreshPresets() {
    const controller = <WledController>this.accessory.context.device;

    if (this.loggingEnabled){
      this.platform.log.info('Requesting presets for controller %s', controller.name);
    }
    
    this.wledClient.refreshPresets();
  }

  /**
   * Refresh effects to update effect information.
   */
  refreshEffects() {
    const controller = <WledController>this.accessory.context.device;

    if (this.loggingEnabled){
      this.platform.log.info('Requesting effects for controller %s', controller.name);
    }
    
    this.wledClient.refreshEffects();
  }

  /**
   * Callback: connection to the controller is established
   */
  onConnected() {
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.info('Controller %s connected', controller.name);
    this.connectionEstablished = true;

    // the websocket is replaced on every reconnect, so the pong listener is registered per connection
    const websocket = this.wledClient.WSAPI?.websocket;
    if (websocket && typeof websocket.on === 'function') {
      websocket.on('pong', () => {
        if (websocket === this.wledClient.WSAPI?.websocket) {
          this.resetHeartbeatInterval();
        }
      });
    }

    this.resetHeartbeatInterval();
  }

  /**
   * Reset the active websocket heartbeat interval. Any websocket data from WLED
   * counts as activity, so the next ping is only sent after the connection has
   * been quiet for heartbeatIntervalMillis.
   */
  resetHeartbeatInterval() {
    this.clearHeartbeat();

    if (
      !this.heartbeatSupported ||
      this.connectionClosed ||
      !this.connectionEstablished
    ) {
      return;
    }

    this.heartbeatIntervalId = setTimeout(() => {
      this.sendHeartbeatPing();
    }, this.heartbeatIntervalMillis);
  }

  /**
   * Send a websocket ping and reconnect if the underlying websocket rejects it or
   * no answer (pong or any other data) is received within pongTimeoutMillis.
   * A ping on a dead connection usually does not fail, so the missing answer is
   * the only reliable indication for a lost connection.
   */
  sendHeartbeatPing() {
    if (
      !this.heartbeatSupported ||
      this.connectionClosed ||
      !this.connectionEstablished
    ) {
      return;
    }

    const controller = <WledController>this.accessory.context.device;
    const websocket = this.wledClient.WSAPI?.websocket;
    const ping = websocket?.ping;

    if (typeof ping !== 'function') {
      this.heartbeatSupported = false;
      this.clearHeartbeat();

      this.platform.log.debug(
        'Controller %s websocket heartbeat disabled; ping() is unavailable.',
        controller.name,
      );

      return;
    }

    try {
      ping.call(websocket);
    } catch (error) {
      this.onHeartbeatFailed(
        `ping failed: ${error instanceof Error ? error.message : error}`,
      );
      return;
    }

    // cleared by resetHeartbeatInterval() as soon as a pong or any other data arrives
    this.pongTimeoutId = setTimeout(() => {
      this.pongTimeoutId = null;
      this.onHeartbeatFailed(
        `no answer within ${this.pongTimeoutMillis / 1000} seconds`,
      );
    }, this.pongTimeoutMillis);
  }

  /**
   * The heartbeat detected a dead connection: drop the websocket and reconnect
   */
  onHeartbeatFailed(reason: string) {
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.info(
      'Controller %s websocket heartbeat %s; reconnecting',
      controller.name,
      reason,
    );

    this.connectionEstablished = false;
    this.clearHeartbeat();

    // the socket is replaced in connect(); events of the old client are ignored from then on
    this.terminateWebsocket();
    this.onDisconnected();
  }

  /**
   * Clear the active websocket heartbeat interval and a pending pong timeout.
   */
  clearHeartbeat() {
    if (this.heartbeatIntervalId !== null) {
      clearTimeout(this.heartbeatIntervalId);
      this.heartbeatIntervalId = null;
    }

    if (this.pongTimeoutId !== null) {
      clearTimeout(this.pongTimeoutId);
      this.pongTimeoutId = null;
    }
  }

  /**
   * Callback: connection to the controller is closed
   */
  onDisconnected() {
    this.connectionEstablished = false;
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.info('Controller %s disconnected', controller.name);
    
    this.clearHeartbeat();
    
    this.scheduleReconnect();
  }

  /**
   * Callback: connection to the controller throws an error (e.g. is closed by controller)
   */
  onError(error) {
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.error(
      'Controller %s communication error: ' + error.message,
      controller.name,
    );
    this.connectionEstablished = false;
    
    this.clearHeartbeat();
    
    this.scheduleReconnect();
  }

  /**
   * (Re)starts the reconnect timer unless the connection was closed on purpose
   */
  scheduleReconnect() {
    if (this.reconnectIntervalId !== null) {
      clearTimeout(this.reconnectIntervalId);
      this.reconnectIntervalId = null;
    }

    if (!this.connectionClosed) {
      this.reconnectIntervalId = setTimeout(() => {
        this.reconnectIntervalId = null;
        if (!this.connectionEstablished) {
          this.connect(true);
        }
      }, this.reconnectIntervalMillis);
    }
  }

  /**
   * After successful connect to the controller, its properties are read and set as
   * accessory information. WLED support different LED stripe types. The configuration is
   * sent via the JSON object "info" and its element "lightCapabilities". The plugin adds
   * its services and characteristics according to the retrieved data. If a specific service
   * is not needed it can be disabled using the settings dialog.
   *
   * See https://kno.wled.ge/interfaces/json-api/#light-capabilities
   *
   * The following behaviour is implemented:
   * Single Color LED stripe or OnOff only: LightBulb with characteristic On and Brightness
   * RGB Color LED stripe: LightBulb with characteristic On, Brightness, Hue, Saturation
   * RGB Color LED stripe with White LED:
   *        - LightBulb with characteristic On, Brightness, Hue, Saturation for RGB
   *        - ColorTemperture characteristic is used if WLED reports CCT supported
   */
  updateAccessoryInformation() {
    const controller = <WledController>this.accessory.context.device;
    this.platform.log.info(
      'Update accessory info for controller %s to: brand=%s product=%s version=%s mac=%s lc=%s',
      controller.name,
      this.wledClient.info.brand,
      this.wledClient.info.product,
      this.wledClient.info.version,
      this.wledClient.info.mac,
      this.wledClient.info.leds.lightCapabilities,
    );
    this.accessory
      .getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(
        this.platform.Characteristic.Manufacturer,
        this.wledClient.info.brand,
      )
      .setCharacteristic(
        this.platform.Characteristic.Model,
        this.wledClient.info.product,
      )
      .setCharacteristic(
        this.platform.Characteristic.FirmwareRevision,
        this.wledClient.info.version,
      )
      .setCharacteristic(
        this.platform.Characteristic.SerialNumber,
        this.wledClient.info.mac,
      );

    if (this.switchAccessory) {
      const switchInfo = this.switchAccessory.getService(
        this.platform.Service.AccessoryInformation,
      );
      if (switchInfo) {
        switchInfo
          .setCharacteristic(
            this.platform.Characteristic.Manufacturer,
            this.wledClient.info.brand,
          )
          .setCharacteristic(
            this.platform.Characteristic.Model,
            this.wledClient.info.product,
          )
          .setCharacteristic(
            this.platform.Characteristic.FirmwareRevision,
            this.wledClient.info.version,
          )
          .setCharacteristic(
            this.platform.Characteristic.SerialNumber,
            `${this.wledClient.info.mac}-switches`,
          );
      }
    }
      
    if (!this.wledClient.info.leds.hasOwnProperty('lightCapabilities')) {
      this.wledClient.info.leds.segmentLightCapabilities = [1];
      this.wledClient.info.leds.lightCapabilities = 1;
      this.platform.log.error('Please update controller %s firmware to latest one!', controller.name);
    }
    const lc: LightCapability = <LightCapability>(
      JSON.parse(this.wledClient.info.leds.lightCapabilities)
    );

    if (lc === LightCapability.OnOff) {
      this.platform.log.info('Controller %s supports OnOff channel', controller.name);
    }

    if (lc === LightCapability.RGB) {
      this.platform.log.info('Controller %s supports RGB channel', controller.name);
    }

    if (lc === LightCapability.White) {
      this.platform.log.info('Controller %s supports White channel', controller.name);
    }

    if (lc === LightCapability.RGBW) {
      this.platform.log.info('Controller %s supports RGBW channel', controller.name);
    }
      
    if (lc === LightCapability.WCCT) {
      this.platform.log.info('Controller %s supports White channel with CCT', controller.name);
    }
    if (lc === LightCapability.RGBWCCT) {
      this.platform.log.info('Controller %s supports RGBW channel with CCT', controller.name);
    }

    // register handlers for the Brightness Characteristic
    if (
      lc > LightCapability.OnOff
    ) {
      this.service
        .getCharacteristic(this.platform.Characteristic.Brightness)
        .onSet(this.setBrightness.bind(this))
        .onGet(this.getBrightness.bind(this));
    }

    // register handlers for the Hue and Saturation Characteristic
    if (lc === LightCapability.RGB || lc === LightCapability.RGBW || lc === LightCapability.RGBWCCT) {
      this.service
        .getCharacteristic(this.platform.Characteristic.Hue)
        .onSet(this.setHue.bind(this))
        .onGet(this.getHue.bind(this));

      this.service
        .getCharacteristic(this.platform.Characteristic.Saturation)
        .onGet(this.getSaturation.bind(this))
        .onSet(this.setSaturation.bind(this));
    }
      
    // register handlers for the Color Temperature Characteristic
    if (lc === LightCapability.WCCT || lc === LightCapability.RGBWCCT) {
      this.service
        .getCharacteristic(this.platform.Characteristic.ColorTemperature)
        .onSet(this.setColorTemperature.bind(this))
        .onGet(this.getColorTemperature.bind(this));
    }
      
      
    this.ledState.LightCapability = lc;
    this.persistAccessoryUpdate();
  }
}
