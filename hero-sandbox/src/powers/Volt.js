import { PowerSet } from './PowerSet.js';

/** STUB — owned by the Volt power agent. */
export class Volt extends PowerSet {
  static id = 'volt';
  static displayName = 'Volt';
  static tagline = 'The fastest man alive... almost';
  static description = '';
  static color = '#d8a21f';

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
