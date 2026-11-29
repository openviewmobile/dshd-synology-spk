/* Minimal DSM app shell: hand the actual UI to the same-origin /dshd/ entry. */
Ext.define('SYNO.SDS.Dshd.Application', {
  extend: 'SYNO.SDS.AppInstance',
  appWindowName: 'SYNO.SDS.Dshd.MainWindow'
});

Ext.define('SYNO.SDS.Dshd.MainWindow', {
  extend: 'SYNO.SDS.AppWindow',
  constructor: function (config) {
    this.callParent([Ext.apply({ title: 'DeepSeek Harness', width: 1100, height: 760 }, config || {})]);
    setTimeout(function () { window.location.href = '/dshd/'; }, 0);
  }
});
