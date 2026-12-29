import { StyleSheet } from 'react-native';

export const authStyles = StyleSheet.create({
  actions: {
    gap: 10,
  },
  card: {
    gap: 20,
  },
  centered: {
    textAlign: 'center',
  },
  checkbox: {
    alignItems: 'center',
    borderRadius: 6,
    borderWidth: 2,
    height: 24,
    justifyContent: 'center',
    width: 24,
  },
  checkboxTarget: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    minWidth: 44,
  },
  checkboxMark: {
    fontSize: 16,
    fontWeight: '800',
    lineHeight: 18,
  },
  field: {
    gap: 6,
  },
  form: {
    gap: 16,
  },
  hero: {
    gap: 16,
    paddingBottom: 16,
  },
  link: {
    minHeight: 44,
    paddingVertical: 10,
  },
  legalLink: {
    justifyContent: 'center',
    minHeight: 44,
    minWidth: 44,
  },
  page: {
    flexGrow: 1,
    paddingHorizontal: 22,
    paddingTop: 10,
    paddingBottom: 24,
  },
  passwordHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  row: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 12,
  },
  switchRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
  },
  terms: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: 12,
  },
  termsCopy: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
});
