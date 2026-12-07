import { knobSelect } from '@consta/stand';
import { reatomFactoryComponent } from '@consta/uikit/__internal__/src/utils/state/reatomFactoryComponent';
import { presetGpnDefault, Theme } from '@consta/uikit/Theme';
import { computed } from '@reatom/core';
import React from 'react';

import { colors } from './__mocks__/data';
import { ExampleVariants } from './examples/ExampleVariants';

export default reatomFactoryComponent(() => {
  const colorAtom = knobSelect('color', colors, colors[0]);

  const preset = computed(() => {
    const color = colorAtom();
    return {
      ...presetGpnDefault,
      ...(color
        ? {
            color: {
              primary: color,
              invert: color,
              accent: color,
            },
          }
        : {}),
    };
  });

  return () => (
    <Theme preset={preset()}>
      <ExampleVariants />
    </Theme>
  );
});
