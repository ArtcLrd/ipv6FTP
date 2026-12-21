import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';
import { RecoveryCodesPanel } from '../RecoveryCodesPanel';

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));

it('shows the whole set as one selectable, accessible multiline text block and requires save acknowledgement', () => {
  const onConfirmed = jest.fn();
  const screen = render(<RecoveryCodesPanel codes={['first test value', 'second test value', 'third test value']} onConfirmed={onConfirmed} />);
  const codeBlock = screen.getByLabelText('Recovery codes, one per line');
  expect(codeBlock.props.selectable).toBe(true);
  expect(codeBlock.props.accessibilityRole).toBe('text');
  expect(typeof codeBlock.props.children).toBe('string');
  expect(codeBlock.props.children.split('\n')).toHaveLength(3);

  const continueButton = screen.getByText('Continue');
  fireEvent.press(continueButton);
  expect(onConfirmed).not.toHaveBeenCalled();

  fireEvent.press(screen.getByRole('checkbox'));
  fireEvent.press(continueButton);
  expect(onConfirmed).toHaveBeenCalledTimes(1);
});
