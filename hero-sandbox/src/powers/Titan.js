import { PowerSet } from './PowerSet.js';

/** STUB — owned by the Titan power agent. */
export class Titan extends PowerSet {
  static id = 'titan';
  static displayName = 'Titan';
  static tagline = 'The angrier he gets, the stronger he gets';
  static description = '';
  static color = '#3f9f3a';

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
