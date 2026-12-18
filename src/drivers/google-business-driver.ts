import { BaseDriver } from './base-driver';

/** Google Business Profile (called Google My Business / `gmb` by Postiz). */
export class GoogleBusinessDriver extends BaseDriver {
  readonly platform = 'google_business';
  readonly label = 'Google Business Profile';
  readonly icon = 'G';
  readonly postizProvider = 'gmb';

  protected getMaxLength() { return 1500; }
  protected getSupportedMedia() { return ['image/jpeg', 'image/png']; }
}
