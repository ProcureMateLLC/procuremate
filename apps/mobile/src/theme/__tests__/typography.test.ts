import { scaleTypography, typography } from '../typography';

it('applies text sizing to every typography token without changing the shared defaults', () => {
  const large = scaleTypography(1.15);
  expect(large.body.fontSize).toBe(18);
  expect(large.display.lineHeight).toBe(46);
  expect(typography.body.fontSize).toBe(16);
});
