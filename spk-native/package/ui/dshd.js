/* DSM app shell: render the same-origin dsh UI inside the DSM app window. */
Ext.define('SYNO.SDS.Dshd.Application', {
  extend: 'SYNO.SDS.AppInstance',
  appWindowName: 'SYNO.SDS.Dshd.MainWindow'
});

Ext.define('SYNO.SDS.Dshd.MainWindow', {
  extend: 'SYNO.SDS.AppWindow',
  constructor: function (config) {
    this.callParent([Ext.apply({
      title: 'DeepSeek Harness',
      width: 1100,
      height: 760,
      layout: 'fit',
      html: '<iframe src="/dshd/" title="DeepSeek Harness" style="display:block;width:100%;height:100%;border:0;background:#07101c"></iframe>'
    }, config || {})]);
  }
});
