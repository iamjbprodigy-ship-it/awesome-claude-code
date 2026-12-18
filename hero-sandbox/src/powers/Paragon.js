import { PowerSet } from './PowerSet.js';

/** STUB — owned by the Paragon power agent. */
export class Paragon extends PowerSet {
  static id = 'paragon';
  static displayName = 'Paragon';
  static tagline = 'Solar-charged alien powerhouse';
  static description = '';
  static color = '#1f4fd8';

  constructor(game, hero) {
    super(game, hero);
    const punch = () => {
      const o = hero.chest();
      const d = hero.aimDir();
      game.damageRay(o, d, 3, 300, { kind: 'blunt' });
    };
    this.abilities = [
      { id: 'punch', label: 'Punch', icon: '👊', cooldown: 0.3, onPress: punch },
      { id: 'a2', label: 'A2', icon: '•', cooldown: 1, onPress() {} },
      { id: 'a3', label: 'A3', icon: '•', cooldown: 1, onPress() {} },
      { id: 'a4', label: 'A4', icon: '★', cooldown: 1, onPress() {} },
    ];
  }
}
